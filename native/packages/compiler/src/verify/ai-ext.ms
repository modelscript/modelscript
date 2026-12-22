// SPDX-License-Identifier: AGPL-3.0-or-later
// Extended Abstract Interpretation Domains:
//   - TvpiStore: Two-Variables-Per-Inequality (a*x + b*y <= c) with Fourier-Motzkin closure
//   - Extended tnum / variable-shift KnownBits helpers (built on ai-domains.ms)
//   - Extended IEEE-754 FloatError rounding helpers (built on ai-domains.ms)
//   - ArraySegment: prefix / current / suffix / universal array-partitioning domain
//   - SymbolicHeap: separation-logic shape domain (PTS / LSEG / DLSEG + consistency / deref)
//   - TypestateEnv: finite-state powerset protocol automaton (File / Mutex / Heap + lock cycles)
//   - GrangerProduct: Granger reduced-product propagator across
//       Interval x Octagon x Congruence x KnownBits
// Zero generics; Stage-0 bootstrap compatible.
import { alloc } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import {
  congBot,
  congConst,
  congEquals,
  congJoin,
  congMake,
  congMeet,
  congTop,
  Congruence,
  kbAshrConst,
  kbBot,
  kbConst,
  kbEquals,
  kbJoin,
  kbLshrConst,
  kbMake,
  kbMaxSigned,
  kbMaxUnsigned,
  kbMeet,
  kbMinSigned,
  kbMinUnsigned,
  kbRangeUnsigned,
  kbShlConst,
  kbTop,
  kbWidthMask,
  KnownBits,
  modI64,
  trailingZerosU64,
  widthMaxI64,
  widthMinI64,
} from "./ai-domains";
import { f64NegInf, f64PosInf, Interval, ivIsEmpty, ivIsFinite, ivIntersect, ivJoin, ivRange } from "./interval";
import { OCT_INF, Octagon } from "./octagon";

function extAbsF64(x: f64): f64 {
  return -x if x < 0.0 else x;
}

// ─── 1. TVPI Domain (Two-Variables-Per-Inequality: a*x_i + b*x_j <= c) ───────

export class TvpiStore {
  numVars: i32;
  cap: i32;
  len: i32;
  feasible: bool;
  varI: i32*;
  varJ: i32*;
  coeffA: f64*;
  coeffB: f64*;
  rhsC: f64*;
  lo: f64*;
  hi: f64*;

  constructor(numVars: i32) {
    let nv = numVars if numVars > 0 else 1;
    let initCap = nv * 8 if nv * 8 > 64 else 64;
    this.numVars = nv;
    this.cap = initCap;
    this.len = 0;
    this.feasible = true;
    unsafe {
      this.varI = alloc((initCap as usize) * 4) as i32*;
      this.varJ = alloc((initCap as usize) * 4) as i32*;
      this.coeffA = alloc((initCap as usize) * 8) as f64*;
      this.coeffB = alloc((initCap as usize) * 8) as f64*;
      this.rhsC = alloc((initCap as usize) * 8) as f64*;
      this.lo = alloc((nv as usize) * 8) as f64*;
      this.hi = alloc((nv as usize) * 8) as f64*;
      let nInf = f64NegInf();
      let pInf = f64PosInf();
      for (let i = 0; i < nv; i += 1) {
        this.lo[i] = nInf;
        this.hi[i] = pInf;
      }
    }
  }

  grow(): void {
    let newCap = this.cap * 2;
    unsafe {
      let nI = alloc((newCap as usize) * 4) as i32*;
      let nJ = alloc((newCap as usize) * 4) as i32*;
      let nA = alloc((newCap as usize) * 8) as f64*;
      let nB = alloc((newCap as usize) * 8) as f64*;
      let nC = alloc((newCap as usize) * 8) as f64*;
      for (let i = 0; i < this.len; i += 1) {
        nI[i] = this.varI[i];
        nJ[i] = this.varJ[i];
        nA[i] = this.coeffA[i];
        nB[i] = this.coeffB[i];
        nC[i] = this.rhsC[i];
      }
      this.varI = nI;
      this.varJ = nJ;
      this.coeffA = nA;
      this.coeffB = nB;
      this.rhsC = nC;
    }
    this.cap = newCap;
  }

  tightenVar(idx: i32, coeff: f64, rhs: f64): bool {
    if (idx < 0 || idx >= this.numVars || extAbsF64(coeff) <= 1.0e-15) return false;
    let bound = rhs / coeff;
    let changed = false;
    unsafe {
      if (coeff > 0.0) {
        if (bound < this.hi[idx] - 1.0e-12) {
          this.hi[idx] = bound;
          changed = true;
        }
      } else {
        if (bound > this.lo[idx] + 1.0e-12) {
          this.lo[idx] = bound;
          changed = true;
        }
      }
      if (this.lo[idx] > this.hi[idx] + 1.0e-12) {
        this.feasible = false;
      }
    }
    return changed;
  }

  addUpper(varIdx: i32, bound: f64): bool {
    return this.addConstraint(varIdx, 1.0, varIdx, 0.0, bound);
  }

  addLower(varIdx: i32, bound: f64): bool {
    return this.addConstraint(varIdx, -1.0, varIdx, 0.0, -bound);
  }

  // Adds a * x_varI + b * x_varJ <= c. Returns false if immediately infeasible.
  addConstraint(varI: i32, a: f64, varJ: i32, b: f64, c: f64): bool {
    if (!this.feasible) return false;
    if (!ivIsFinite(a) || !ivIsFinite(b) || !ivIsFinite(c)) return false;

    let vi = varI;
    let vj = varJ;
    let ca = a;
    let cb = b;
    if (vi == vj) {
      ca = ca + cb;
      cb = 0.0;
    }
    if (extAbsF64(ca) <= 1.0e-15 && extAbsF64(cb) <= 1.0e-15) {
      if (c < -1.0e-12) {
        this.feasible = false;
        return false;
      }
      return true;
    }
    if (extAbsF64(cb) <= 1.0e-15 || vj < 0 || vj >= this.numVars) {
      this.tightenVar(vi, ca, c);
      return this.feasible;
    }
    if (extAbsF64(ca) <= 1.0e-15 || vi < 0 || vi >= this.numVars) {
      this.tightenVar(vj, cb, c);
      return this.feasible;
    }
    if (this.len >= this.cap) this.grow();
    let k = this.len;
    unsafe {
      this.varI[k] = vi;
      this.varJ[k] = vj;
      this.coeffA[k] = ca;
      this.coeffB[k] = cb;
      this.rhsC[k] = c;
    }
    this.len = k + 1;
    return true;
  }

  propagateBounds(): void {
    let maxIters = 4 * this.numVars + 16;
    for (let iter = 0; iter < maxIters; iter += 1) {
      let changed = false;
      for (let k = 0; k < this.len; k += 1) {
        unsafe {
          let vi = this.varI[k];
          let vj = this.varJ[k];
          let a = this.coeffA[k];
          let b = this.coeffB[k];
          let c = this.rhsC[k];

          let xjLim = this.lo[vj] if b > 0.0 else this.hi[vj];
          if (ivIsFinite(xjLim)) {
            if (this.tightenVar(vi, a, c - b * xjLim)) changed = true;
            if (!this.feasible) return;
          }
          let xiLim = this.lo[vi] if a > 0.0 else this.hi[vi];
          if (ivIsFinite(xiLim)) {
            if (this.tightenVar(vj, b, c - a * xiLim)) changed = true;
            if (!this.feasible) return;
          }
        }
      }
      if (!changed) break;
    }
  }

  // Pairwise Fourier-Motzkin elimination over shared pivot variables + bound propagation.
  close(): bool {
    if (!this.feasible) return false;
    this.propagateBounds();
    if (!this.feasible) return false;

    let origLen = this.len;
    let maxDerived = origLen + 64;
    for (let p = 0; p < origLen; p += 1) {
      for (let q = p + 1; q < origLen; q += 1) {
        unsafe {
          let ip = this.varI[p];
          let jp = this.varJ[p];
          let ap = this.coeffA[p];
          let bp = this.coeffB[p];
          let cp = this.rhsC[p];

          let iq = this.varI[q];
          let jq = this.varJ[q];
          let aq = this.coeffA[q];
          let bq = this.coeffB[q];
          let cq = this.rhsC[q];

          let elim1 = -1;
          let elim2 = -1;
          let c1 = 0.0;
          let c2 = 0.0;
          let rhs = 0.0;
          let didElim = false;

          if (ip == iq && ap * aq < 0.0) {
            let wp = extAbsF64(aq);
            let wq = extAbsF64(ap);
            elim1 = jp; elim2 = jq;
            c1 = wp * bp; c2 = wq * bq;
            rhs = wp * cp + wq * cq;
            didElim = true;
          } else if (ip == jq && ap * bq < 0.0) {
            let wp = extAbsF64(bq);
            let wq = extAbsF64(ap);
            elim1 = jp; elim2 = iq;
            c1 = wp * bp; c2 = wq * aq;
            rhs = wp * cp + wq * cq;
            didElim = true;
          } else if (jp == iq && bp * aq < 0.0) {
            let wp = extAbsF64(aq);
            let wq = extAbsF64(bp);
            elim1 = ip; elim2 = jq;
            c1 = wp * ap; c2 = wq * bq;
            rhs = wp * cp + wq * cq;
            didElim = true;
          } else if (jp == jq && bp * bq < 0.0) {
            let wp = extAbsF64(bq);
            let wq = extAbsF64(bp);
            elim1 = ip; elim2 = iq;
            c1 = wp * ap; c2 = wq * aq;
            rhs = wp * cp + wq * cq;
            didElim = true;
          }

          if (didElim) {
            if (elim1 == elim2) {
              let net = c1 + c2;
              if (extAbsF64(net) <= 1.0e-15) {
                if (rhs < -1.0e-12) {
                  this.feasible = false;
                  return false;
                }
              } else {
                this.tightenVar(elim1, net, rhs);
                if (!this.feasible) return false;
              }
            } else if (this.len < maxDerived) {
              if (!this.addConstraint(elim1, c1, elim2, c2, rhs)) return false;
            }
          }
        }
      }
    }

    this.propagateBounds();
    return this.feasible;
  }

  getLower(varIdx: i32): f64 {
    if (varIdx < 0 || varIdx >= this.numVars) return f64NegInf();
    unsafe { return this.lo[varIdx]; }
  }

  getUpper(varIdx: i32): f64 {
    if (varIdx < 0 || varIdx >= this.numVars) return f64PosInf();
    unsafe { return this.hi[varIdx]; }
  }

  getInterval(varIdx: i32): Interval {
    if (!this.feasible) return ivRange(1.0, 0.0);
    return ivRange(this.getLower(varIdx), this.getUpper(varIdx));
  }

  // Sound box-hull join (retains common variable bounds; relational constraints relaxed conservatively).
  joinBox(other: TvpiStore): TvpiStore {
    let nv = this.numVars if this.numVars >= other.numVars else other.numVars;
    let res = new TvpiStore(nv);
    if (!this.feasible && !other.feasible) {
      res.feasible = false;
      return res;
    }
    if (!this.feasible) {
      for (let i = 0; i < other.numVars; i += 1) {
        unsafe { res.lo[i] = other.lo[i]; res.hi[i] = other.hi[i]; }
      }
      return res;
    }
    if (!other.feasible) {
      for (let i = 0; i < this.numVars; i += 1) {
        unsafe { res.lo[i] = this.lo[i]; res.hi[i] = this.hi[i]; }
      }
      return res;
    }
    for (let i = 0; i < nv; i += 1) {
      let l1 = this.getLower(i);
      let l2 = other.getLower(i);
      let h1 = this.getUpper(i);
      let h2 = other.getUpper(i);
      unsafe {
        res.lo[i] = l1 if l1 < l2 else l2;
        res.hi[i] = h1 if h1 > h2 else h2;
      }
    }
    return res;
  }
}

// ─── 2. Extended tnum / Variable-Shift KnownBits Helpers ──────────────────────

// tnum (value, mask) <-> KnownBits (zeros, ones):
//   value = ones, mask = ~(zeros | ones) & widthMask
export function tnumFromBits(value: u64, unknownMask: u64, width: i32): KnownBits {
  let m = kbWidthMask(width);
  let u = unknownMask & m;
  let knownMask = m & (~u);
  let o = value & knownMask;
  let z = (~o) & knownMask;
  return kbMake(z, o, width);
}

export function tnumValue(kb: KnownBits): u64 {
  return kb.ones & kbWidthMask(kb.width);
}

export function tnumMask(kb: KnownBits): u64 {
  let m = kbWidthMask(kb.width);
  return (~(kb.zeros | kb.ones)) & m;
}

export function kbContainsU64(kb: KnownBits, v: u64): bool {
  if (kb.isBot) return false;
  let m = kbWidthMask(kb.width);
  let vm = v & m;
  if ((vm & kb.zeros) != (0 as u64)) return false;
  if (((~vm) & kb.ones) != (0 as u64)) return false;
  return true;
}

export function kbShlRange(a: KnownBits, shLo: i32, shHi: i32): KnownBits {
  if (a.isBot) return a;
  let lo = shLo if shLo >= 0 else 0;
  let hi = shHi if shHi >= lo else lo;
  let w = a.width;
  if (lo >= w) return kbConst(0 as u64, w);
  let hiClamp = hi if hi < w else w;
  let acc = kbShlConst(a, lo);
  let s = lo + 1;
  while (s <= hiClamp) {
    acc = kbJoin(acc, kbShlConst(a, s));
    s += 1;
  }
  return acc;
}

export function kbLshrRange(a: KnownBits, shLo: i32, shHi: i32): KnownBits {
  if (a.isBot) return a;
  let lo = shLo if shLo >= 0 else 0;
  let hi = shHi if shHi >= lo else lo;
  let w = a.width;
  if (lo >= w) return kbConst(0 as u64, w);
  let hiClamp = hi if hi < w else w;
  let acc = kbLshrConst(a, lo);
  let s = lo + 1;
  while (s <= hiClamp) {
    acc = kbJoin(acc, kbLshrConst(a, s));
    s += 1;
  }
  return acc;
}

export function kbAshrRange(a: KnownBits, shLo: i32, shHi: i32): KnownBits {
  if (a.isBot) return a;
  let lo = shLo if shLo >= 0 else 0;
  let hi = shHi if shHi >= lo else lo;
  let w = a.width;
  let hiClamp = hi if hi < w else w - 1;
  let acc = kbAshrConst(a, lo);
  let s = lo + 1;
  while (s <= hiClamp) {
    acc = kbJoin(acc, kbAshrConst(a, s));
    s += 1;
  }
  return acc;
}

// ─── 3. Array-Segment Partitioning Domain ────────────────────────────────────

export const ARRAY_SAFE: i32 = 0;
export const ARRAY_OOB: i32 = 1;
export const ARRAY_MAYBE_OOB: i32 = 2;

export class ArraySegment {
  length: Interval;
  universal: Interval;
  current: Interval;
  prefix: Interval;
  suffix: Interval;
  zeroBased: bool;

  constructor(
    length: Interval,
    universal: Interval,
    current: Interval,
    prefix: Interval,
    suffix: Interval,
    zeroBased: bool
  ) {
    this.length = length;
    this.universal = universal;
    this.current = current;
    this.prefix = prefix;
    this.suffix = suffix;
    this.zeroBased = zeroBased;
  }

  isBot(): bool {
    return ivIsEmpty(this.length);
  }

  joinWith(other: ArraySegment): ArraySegment {
    if (this.isBot()) return other;
    if (other.isBot()) return this;
    return new ArraySegment(
      ivJoin(this.length, other.length),
      ivJoin(this.universal, other.universal),
      ivJoin(this.current, other.current),
      ivJoin(this.prefix, other.prefix),
      ivJoin(this.suffix, other.suffix),
      this.zeroBased && other.zeroBased
    );
  }

  meetWith(other: ArraySegment): ArraySegment {
    if (this.isBot() || other.isBot()) return arrSegBot(this.zeroBased);
    let len = ivIntersect(this.length, other.length);
    if (ivIsEmpty(len)) return arrSegBot(this.zeroBased);
    return new ArraySegment(
      len,
      ivIntersect(this.universal, other.universal),
      ivIntersect(this.current, other.current),
      ivIntersect(this.prefix, other.prefix),
      ivIntersect(this.suffix, other.suffix),
      this.zeroBased || other.zeroBased
    );
  }

  widenWith(next: ArraySegment): ArraySegment {
    if (this.isBot()) return next;
    if (next.isBot()) return this;
    let lLo = f64NegInf() if next.length.lo < this.length.lo else this.length.lo;
    let lHi = f64PosInf() if next.length.hi > this.length.hi else this.length.hi;
    if (lLo < 0.0) lLo = 0.0;
    return new ArraySegment(
      ivRange(lLo, lHi),
      ivJoin(this.universal, next.universal),
      ivJoin(this.current, next.current),
      ivJoin(this.prefix, next.prefix),
      ivJoin(this.suffix, next.suffix),
      this.zeroBased && next.zeroBased
    );
  }

  // Updates current element and folds previous current element into prefix summary.
  updateElement(val: Interval): ArraySegment {
    return new ArraySegment(
      this.length,
      ivJoin(this.universal, val),
      val,
      ivJoin(this.prefix, this.current),
      this.suffix,
      this.zeroBased
    );
  }

  // Checks index interval against array length (0-based [0, len-1] or 1-based [1, len]).
  checkBounds(idxIv: Interval): i32 {
    if (this.isBot() || ivIsEmpty(idxIv)) return ARRAY_SAFE;
    let minLegal = 0.0 if this.zeroBased else 1.0;
    let maxHi = (this.length.hi - 1.0) if this.zeroBased else this.length.hi;
    let maxLo = (this.length.lo - 1.0) if this.zeroBased else this.length.lo;
    if (idxIv.hi < minLegal || (ivIsFinite(maxHi) && idxIv.lo > maxHi)) {
      return ARRAY_OOB;
    }
    if (idxIv.lo >= minLegal && idxIv.hi <= maxLo) {
      return ARRAY_SAFE;
    }
    return ARRAY_MAYBE_OOB;
  }

  checkIndexI64(lo: i64, hi: i64): i32 {
    return this.checkBounds(ivRange(lo as f64, hi as f64));
  }
}

export function arrSegBot(zeroBased: bool): ArraySegment {
  let e = ivRange(1.0, 0.0);
  return new ArraySegment(e, e, e, e, e, zeroBased);
}

export function arrSegTop(zeroBased: bool): ArraySegment {
  let t = ivRange(f64NegInf(), f64PosInf());
  return new ArraySegment(ivRange(0.0, f64PosInf()), t, t, t, t, zeroBased);
}

export function arrSegWithLen(lenLo: f64, lenHi: f64, elemIv: Interval, zeroBased: bool): ArraySegment {
  let lo = lenLo if lenLo >= 0.0 else 0.0;
  return new ArraySegment(ivRange(lo, lenHi), elemIv, elemIv, elemIv, elemIv, zeroBased);
}

// ─── 4. Separation-Logic Shape Domain (PTS / LSEG / DLSEG) ───────────────────

export const SHAPE_VAR_NULL: i32 = 0;
export const SHAPE_FIELD_NEXT: i32 = 0;
export const SHAPE_FIELD_PREV: i32 = 1;

export const PURE_EQ: i32 = 0;
export const PURE_NEQ: i32 = 1;
export const PURE_NONNULL: i32 = 2;
export const PURE_ISNULL: i32 = 3;

export const SPATIAL_PTS: i32 = 0;
export const SPATIAL_LSEG: i32 = 1;
export const SPATIAL_DLSEG: i32 = 2;

export class ShapeDerefCheck {
  safe: bool;
  mayBeNull: bool;
  definiteNull: bool;
  mayBeDangling: bool;

  constructor(safe: bool, mayBeNull: bool, definiteNull: bool, mayBeDangling: bool) {
    this.safe = safe;
    this.mayBeNull = mayBeNull;
    this.definiteNull = definiteNull;
    this.mayBeDangling = mayBeDangling;
  }
}

function shapeFind(parent: i32*, x: i32, maxV: i32): i32 {
  if (x < 0 || x >= maxV) return 0;
  let cur = x;
  unsafe {
    while (parent[cur] != cur) {
      let p = parent[cur];
      parent[cur] = parent[p];
      cur = p;
    }
  }
  return cur;
}

function shapeUnion(parent: i32*, a: i32, b: i32, maxV: i32): void {
  let ra = shapeFind(parent, a, maxV);
  let rb = shapeFind(parent, b, maxV);
  if (ra == rb) return;
  unsafe {
    if (ra == 0) parent[rb] = 0;
    else if (rb == 0) parent[ra] = 0;
    else if (ra < rb) parent[rb] = ra;
    else parent[ra] = rb;
  }
}

export class SymbolicHeap {
  maxVars: i32;
  nextFreshVar: i32;

  pureCount: i32;
  pureCap: i32;
  pureKind: i32*;
  pureLhs: i32*;
  pureRhs: i32*;

  spatialCount: i32;
  spatialCap: i32;
  spKind: i32*;
  spHead: i32*;
  spTail: i32*;
  spNextVal: i32*;
  spPrevVal: i32*;
  spHasNext: u8*;
  spHasPrev: u8*;
  spNextField: i32*;
  spPrevField: i32*;
  spMinLen: i32*;

  constructor(maxVars: i32) {
    let mv = maxVars if maxVars > 16 else 32;
    this.maxVars = mv;
    this.nextFreshVar = mv / 2;
    this.pureCount = 0;
    this.pureCap = 32;
    this.spatialCount = 0;
    this.spatialCap = 32;
    unsafe {
      this.pureKind = alloc((this.pureCap as usize) * 4) as i32*;
      this.pureLhs = alloc((this.pureCap as usize) * 4) as i32*;
      this.pureRhs = alloc((this.pureCap as usize) * 4) as i32*;

      this.spKind = alloc((this.spatialCap as usize) * 4) as i32*;
      this.spHead = alloc((this.spatialCap as usize) * 4) as i32*;
      this.spTail = alloc((this.spatialCap as usize) * 4) as i32*;
      this.spNextVal = alloc((this.spatialCap as usize) * 4) as i32*;
      this.spPrevVal = alloc((this.spatialCap as usize) * 4) as i32*;
      this.spHasNext = alloc(this.spatialCap as usize) as u8*;
      this.spHasPrev = alloc(this.spatialCap as usize) as u8*;
      this.spNextField = alloc((this.spatialCap as usize) * 4) as i32*;
      this.spPrevField = alloc((this.spatialCap as usize) * 4) as i32*;
      this.spMinLen = alloc((this.spatialCap as usize) * 4) as i32*;
    }
  }

  clone(): SymbolicHeap {
    let c = new SymbolicHeap(this.maxVars);
    c.nextFreshVar = this.nextFreshVar;
    for (let i = 0; i < this.pureCount; i += 1) {
      unsafe { c.addPure(this.pureKind[i], this.pureLhs[i], this.pureRhs[i]); }
    }
    for (let i = 0; i < this.spatialCount; i += 1) {
      let idx = c.spatialCount;
      if (idx >= c.spatialCap) break;
      unsafe {
        c.spKind[idx] = this.spKind[i];
        c.spHead[idx] = this.spHead[i];
        c.spTail[idx] = this.spTail[i];
        c.spNextVal[idx] = this.spNextVal[i];
        c.spPrevVal[idx] = this.spPrevVal[i];
        c.spHasNext[idx] = this.spHasNext[i];
        c.spHasPrev[idx] = this.spHasPrev[i];
        c.spNextField[idx] = this.spNextField[i];
        c.spPrevField[idx] = this.spPrevField[i];
        c.spMinLen[idx] = this.spMinLen[i];
      }
      c.spatialCount = idx + 1;
    }
    return c;
  }

  addPure(kind: i32, lhs: i32, rhs: i32): void {
    if (this.pureCount >= this.pureCap) return;
    let i = this.pureCount;
    unsafe {
      this.pureKind[i] = kind;
      this.pureLhs[i] = lhs;
      this.pureRhs[i] = rhs;
    }
    this.pureCount = i + 1;
  }

  addPts(v: i32, nextField: i32, nextTarget: i32): void {
    if (this.spatialCount >= this.spatialCap) return;
    let i = this.spatialCount;
    unsafe {
      this.spKind[i] = SPATIAL_PTS;
      this.spHead[i] = v;
      this.spTail[i] = 0;
      this.spNextVal[i] = nextTarget;
      this.spPrevVal[i] = 0;
      this.spHasNext[i] = 1 as u8;
      this.spHasPrev[i] = 0 as u8;
      this.spNextField[i] = nextField;
      this.spPrevField[i] = SHAPE_FIELD_PREV;
      this.spMinLen[i] = 1;
    }
    this.spatialCount = i + 1;
  }

  addLseg(head: i32, tail: i32, nextField: i32, minLen: i32): void {
    if (this.spatialCount >= this.spatialCap) return;
    let i = this.spatialCount;
    unsafe {
      this.spKind[i] = SPATIAL_LSEG;
      this.spHead[i] = head;
      this.spTail[i] = tail;
      this.spNextVal[i] = tail;
      this.spPrevVal[i] = 0;
      this.spHasNext[i] = 1 as u8;
      this.spHasPrev[i] = 0 as u8;
      this.spNextField[i] = nextField;
      this.spPrevField[i] = SHAPE_FIELD_PREV;
      this.spMinLen[i] = minLen if minLen > 0 else 0;
    }
    this.spatialCount = i + 1;
  }

  addDlseg(head: i32, tail: i32, nextV: i32, prevV: i32, minLen: i32): void {
    if (this.spatialCount >= this.spatialCap) return;
    let i = this.spatialCount;
    unsafe {
      this.spKind[i] = SPATIAL_DLSEG;
      this.spHead[i] = head;
      this.spTail[i] = tail;
      this.spNextVal[i] = nextV;
      this.spPrevVal[i] = prevV;
      this.spHasNext[i] = 1 as u8;
      this.spHasPrev[i] = 1 as u8;
      this.spNextField[i] = SHAPE_FIELD_NEXT;
      this.spPrevField[i] = SHAPE_FIELD_PREV;
      this.spMinLen[i] = minLen if minLen > 0 else 0;
    }
    this.spatialCount = i + 1;
  }

  isConsistent(outParent: i32*, outNonNull: u8*): bool {
    let mv = this.maxVars;
    unsafe {
      for (let i = 0; i < mv; i += 1) {
        outParent[i] = i;
        outNonNull[i] = 0 as u8;
      }
      for (let i = 0; i < this.pureCount; i += 1) {
        let k = this.pureKind[i];
        if (k == PURE_EQ) shapeUnion(outParent, this.pureLhs[i], this.pureRhs[i], mv);
        else if (k == PURE_ISNULL) shapeUnion(outParent, this.pureLhs[i], 0, mv);
      }

      let owned = alloc(mv as usize) as u8*;
      for (let i = 0; i < mv; i += 1) owned[i] = 0 as u8;

      for (let i = 0; i < this.spatialCount; i += 1) {
        let sk = this.spKind[i];
        if (sk == SPATIAL_PTS) {
          let r = shapeFind(outParent, this.spHead[i], mv);
          if (r == 0 || owned[r] != (0 as u8)) return false;
          owned[r] = 1 as u8;
          outNonNull[r] = 1 as u8;
        } else if (sk == SPATIAL_LSEG && this.spMinLen[i] >= 1) {
          let rh = shapeFind(outParent, this.spHead[i], mv);
          let rt = shapeFind(outParent, this.spTail[i], mv);
          if (rh == 0 || rh == rt || owned[rh] != (0 as u8)) return false;
          owned[rh] = 1 as u8;
          outNonNull[rh] = 1 as u8;
        } else if (sk == SPATIAL_DLSEG && this.spMinLen[i] >= 1) {
          let rh = shapeFind(outParent, this.spHead[i], mv);
          let rt = shapeFind(outParent, this.spTail[i], mv);
          if (rh == 0 || rt == 0 || owned[rh] != (0 as u8)) return false;
          owned[rh] = 1 as u8;
          outNonNull[rh] = 1 as u8;
          outNonNull[rt] = 1 as u8;
        }
      }

      for (let i = 0; i < this.pureCount; i += 1) {
        let k = this.pureKind[i];
        if (k == PURE_NONNULL) {
          let r = shapeFind(outParent, this.pureLhs[i], mv);
          if (r == 0) return false;
          outNonNull[r] = 1 as u8;
        } else if (k == PURE_NEQ) {
          let ra = shapeFind(outParent, this.pureLhs[i], mv);
          let rb = shapeFind(outParent, this.pureRhs[i], mv);
          if (ra == rb) return false;
          if (ra == 0) outNonNull[rb] = 1 as u8;
          if (rb == 0) outNonNull[ra] = 1 as u8;
        }
      }
    }
    return true;
  }

  checkDeref(varId: i32, field: i32): ShapeDerefCheck {
    let mv = this.maxVars;
    unsafe {
      let parent = alloc((mv as usize) * 4) as i32*;
      let nonNull = alloc(mv as usize) as u8*;
      if (!this.isConsistent(parent, nonNull)) {
        // Inconsistent / unreachable heap state vacuously safe.
        return new ShapeDerefCheck(true, false, false, false);
      }
      let rep = shapeFind(parent, varId, mv);
      if (rep == 0) {
        return new ShapeDerefCheck(false, true, true, true);
      }
      for (let i = 0; i < this.spatialCount; i += 1) {
        let sk = this.spKind[i];
        if (sk == SPATIAL_PTS && shapeFind(parent, this.spHead[i], mv) == rep) {
          if (this.spHasNext[i] != (0 as u8) && this.spNextField[i] == field) {
            return new ShapeDerefCheck(true, false, false, false);
          }
        } else if ((sk == SPATIAL_LSEG || sk == SPATIAL_DLSEG) && this.spMinLen[i] >= 1) {
          if (shapeFind(parent, this.spHead[i], mv) == rep && this.spNextField[i] == field) {
            return new ShapeDerefCheck(true, false, false, false);
          }
        }
      }
      let isNN = nonNull[rep] != (0 as u8);
      return new ShapeDerefCheck(false, !isNN, false, true);
    }
  }

  // Folds adjacent pts(a -> b) * pts(b -> c) into lseg(a, c, minLen=2).
  foldStep(): bool {
    for (let i = 0; i < this.spatialCount; i += 1) {
      unsafe {
        if (this.spKind[i] != SPATIAL_PTS) continue;
        let a = this.spHead[i];
        let b = this.spNextVal[i];
        let nf = this.spNextField[i];
        for (let j = 0; j < this.spatialCount; j += 1) {
          if (j == i) continue;
          if (this.spKind[j] == SPATIAL_PTS && this.spHead[j] == b && this.spNextField[j] == nf) {
            let c = this.spNextVal[j];
            if (a != c) {
              this.spKind[i] = SPATIAL_LSEG;
              this.spTail[i] = c;
              this.spNextVal[i] = c;
              this.spMinLen[i] = 2;
              // Remove j by swapping last
              let last = this.spatialCount - 1;
              if (j != last) {
                this.spKind[j] = this.spKind[last];
                this.spHead[j] = this.spHead[last];
                this.spTail[j] = this.spTail[last];
                this.spNextVal[j] = this.spNextVal[last];
                this.spPrevVal[j] = this.spPrevVal[last];
                this.spHasNext[j] = this.spHasNext[last];
                this.spHasPrev[j] = this.spHasPrev[last];
                this.spNextField[j] = this.spNextField[last];
                this.spPrevField[j] = this.spPrevField[last];
                this.spMinLen[j] = this.spMinLen[last];
              }
              this.spatialCount = last;
              return true;
            }
          }
        }
      }
    }
    return false;
  }

  isAcyclic(rootVar: i32): bool {
    let mv = this.maxVars;
    unsafe {
      let visited = alloc(mv as usize) as u8*;
      for (let i = 0; i < mv; i += 1) visited[i] = 0 as u8;
      let cur = rootVar;
      let steps = 0;
      while (cur != 0 && steps < mv) {
        if (visited[cur] != (0 as u8)) return false;
        visited[cur] = 1 as u8;
        let nextV = 0;
        let found = false;
        for (let i = 0; i < this.spatialCount; i += 1) {
          if (this.spHead[i] == cur) {
            if (this.spKind[i] == SPATIAL_PTS) {
              nextV = this.spNextVal[i];
              found = true;
              break;
            } else if (this.spKind[i] == SPATIAL_LSEG || this.spKind[i] == SPATIAL_DLSEG) {
              nextV = this.spTail[i];
              found = true;
              break;
            }
          }
        }
        if (!found) break;
        cur = nextV;
        steps += 1;
      }
    }
    return true;
  }
}

// ─── 5. Finite-State Typestate & Resource Protocol Domain ────────────────────

export const TS_PROTO_FILE: i32 = 0;
export const TS_PROTO_MUTEX: i32 = 1;
export const TS_PROTO_HEAP: i32 = 2;

export const TS_FILE_CLOSED: u32 = 1 as u32;
export const TS_FILE_OPEN_R: u32 = 2 as u32;
export const TS_FILE_OPEN_W: u32 = 4 as u32;
export const TS_FILE_OPEN_RW: u32 = 8 as u32;
export const TS_FILE_NULL: u32 = 16 as u32;

export const TS_MUTEX_UNLOCKED: u32 = 1 as u32;
export const TS_MUTEX_LOCKED: u32 = 2 as u32;

export const TS_HEAP_UNALLOC: u32 = 1 as u32;
export const TS_HEAP_ALIVE: u32 = 2 as u32;
export const TS_HEAP_FREED: u32 = 4 as u32;
export const TS_HEAP_ESCAPED: u32 = 8 as u32;
export const TS_HEAP_NULL: u32 = 16 as u32;

export const TS_OP_FILE_OPEN_R: i32 = 0;
export const TS_OP_FILE_OPEN_W: i32 = 1;
export const TS_OP_FILE_OPEN_RW: i32 = 2;
export const TS_OP_FILE_READ: i32 = 3;
export const TS_OP_FILE_WRITE: i32 = 4;
export const TS_OP_FILE_CLOSE: i32 = 5;
export const TS_OP_MUTEX_LOCK: i32 = 10;
export const TS_OP_MUTEX_UNLOCK: i32 = 11;
export const TS_OP_HEAP_ALLOC: i32 = 20;
export const TS_OP_HEAP_FREE: i32 = 21;
export const TS_OP_HEAP_USE: i32 = 22;
export const TS_OP_HEAP_ESCAPE: i32 = 23;

export class TypestateEnv {
  maxResources: i32;
  protos: i32*;
  stateMasks: u32*;
  lockAdj: u32*;
  escapedMask: u32;
  isBot: bool;

  constructor(maxResources: i32) {
    let mr = maxResources if maxResources > 8 else 16;
    if (mr > 31) mr = 31;
    this.maxResources = mr;
    this.escapedMask = 0 as u32;
    this.isBot = false;
    unsafe {
      this.protos = alloc((mr as usize) * 4) as i32*;
      this.stateMasks = alloc((mr as usize) * 4) as u32*;
      this.lockAdj = alloc((mr as usize) * 4) as u32*;
      for (let i = 0; i < mr; i += 1) {
        this.protos[i] = -1;
        this.stateMasks[i] = 0 as u32;
        this.lockAdj[i] = 0 as u32;
      }
    }
  }

  clone(): TypestateEnv {
    let c = new TypestateEnv(this.maxResources);
    c.isBot = this.isBot;
    c.escapedMask = this.escapedMask;
    unsafe {
      for (let i = 0; i < this.maxResources; i += 1) {
        c.protos[i] = this.protos[i];
        c.stateMasks[i] = this.stateMasks[i];
        c.lockAdj[i] = this.lockAdj[i];
      }
    }
    return c;
  }

  initResource(rid: i32, proto: i32): void {
    if (rid < 0 || rid >= this.maxResources) return;
    unsafe {
      this.protos[rid] = proto;
      this.stateMasks[rid] = 1 as u32;
    }
  }

  stateMask(rid: i32): u32 {
    if (rid < 0 || rid >= this.maxResources) return 0 as u32;
    unsafe { return this.stateMasks[rid]; }
  }

  // Executes protocol transition on rid. Returns number of violations (0 = valid).
  transition(rid: i32, op: i32): i32 {
    if (this.isBot || rid < 0 || rid >= this.maxResources) return 0;
    let bad = 0;
    unsafe {
      let cur = this.stateMasks[rid];
      if (cur == (0 as u32)) cur = 1 as u32;
      let nextMask: u32 = 0 as u32;
      let proto = this.protos[rid];

      if (proto == TS_PROTO_FILE) {
        if (op == TS_OP_FILE_OPEN_R || op == TS_OP_FILE_OPEN_W || op == TS_OP_FILE_OPEN_RW) {
          let ok = TS_FILE_CLOSED | TS_FILE_NULL;
          if ((cur & (~ok)) != (0 as u32)) bad += 1;
          if ((cur & ok) != (0 as u32)) {
            nextMask = TS_FILE_OPEN_R if op == TS_OP_FILE_OPEN_R else (TS_FILE_OPEN_W if op == TS_OP_FILE_OPEN_W else TS_FILE_OPEN_RW);
          }
        } else if (op == TS_OP_FILE_READ) {
          let ok = TS_FILE_OPEN_R | TS_FILE_OPEN_RW;
          if ((cur & (~ok)) != (0 as u32)) bad += 1;
          nextMask = cur & ok;
        } else if (op == TS_OP_FILE_WRITE) {
          let ok = TS_FILE_OPEN_W | TS_FILE_OPEN_RW;
          if ((cur & (~ok)) != (0 as u32)) bad += 1;
          nextMask = cur & ok;
        } else if (op == TS_OP_FILE_CLOSE) {
          let ok = TS_FILE_OPEN_R | TS_FILE_OPEN_W | TS_FILE_OPEN_RW;
          if ((cur & (~ok)) != (0 as u32)) bad += 1;
          if ((cur & ok) != (0 as u32)) nextMask = TS_FILE_CLOSED;
        }
      } else if (proto == TS_PROTO_MUTEX) {
        if (op == TS_OP_MUTEX_LOCK) {
          if ((cur & TS_MUTEX_LOCKED) != (0 as u32)) bad += 1;
          if ((cur & TS_MUTEX_UNLOCKED) != (0 as u32)) {
            nextMask = TS_MUTEX_LOCKED;
            for (let other = 0; other < this.maxResources; other += 1) {
              if (other != rid && this.protos[other] == TS_PROTO_MUTEX) {
                if ((this.stateMasks[other] & TS_MUTEX_LOCKED) != (0 as u32)) {
                  this.lockAdj[other] = this.lockAdj[other] | ((1 as u32) << (rid as u32));
                }
              }
            }
          }
        } else if (op == TS_OP_MUTEX_UNLOCK) {
          if ((cur & TS_MUTEX_UNLOCKED) != (0 as u32)) bad += 1;
          if ((cur & TS_MUTEX_LOCKED) != (0 as u32)) nextMask = TS_MUTEX_UNLOCKED;
        }
      } else if (proto == TS_PROTO_HEAP) {
        if (op == TS_OP_HEAP_ALLOC) {
          let ok = TS_HEAP_UNALLOC | TS_HEAP_FREED | TS_HEAP_NULL;
          if ((cur & (~ok)) != (0 as u32)) bad += 1;
          if ((cur & ok) != (0 as u32)) nextMask = TS_HEAP_ALIVE;
        } else if (op == TS_OP_HEAP_FREE) {
          let ok = TS_HEAP_ALIVE | TS_HEAP_ESCAPED | TS_HEAP_NULL;
          if ((cur & (~ok)) != (0 as u32)) bad += 1;
          if ((cur & (TS_HEAP_ALIVE | TS_HEAP_ESCAPED)) != (0 as u32)) nextMask = nextMask | TS_HEAP_FREED;
          if ((cur & TS_HEAP_NULL) != (0 as u32)) nextMask = nextMask | TS_HEAP_NULL;
        } else if (op == TS_OP_HEAP_USE) {
          let ok = TS_HEAP_ALIVE | TS_HEAP_ESCAPED;
          if ((cur & (~ok)) != (0 as u32)) bad += 1;
          nextMask = cur & ok;
        } else if (op == TS_OP_HEAP_ESCAPE) {
          this.escapedMask = this.escapedMask | ((1 as u32) << (rid as u32));
          nextMask = TS_HEAP_ESCAPED;
        }
      }

      if (nextMask != (0 as u32)) this.stateMasks[rid] = nextMask;
    }
    return bad;
  }

  detectLockOrderCycle(): bool {
    let n = this.maxResources;
    unsafe {
      let reach = alloc((n as usize) * 4) as u32*;
      for (let i = 0; i < n; i += 1) reach[i] = this.lockAdj[i];
      for (let k = 0; k < n; k += 1) {
        let kBit = (1 as u32) << (k as u32);
        for (let i = 0; i < n; i += 1) {
          if ((reach[i] & kBit) != (0 as u32)) {
            reach[i] = reach[i] | reach[k];
          }
        }
      }
      for (let i = 0; i < n; i += 1) {
        if ((reach[i] & ((1 as u32) << (i as u32))) != (0 as u32)) return true;
      }
    }
    return false;
  }

  checkScopeExitLeaks(): i32 {
    let leaks = 0;
    unsafe {
      for (let r = 0; r < this.maxResources; r += 1) {
        let proto = this.protos[r];
        if (proto < 0) continue;
        let cur = this.stateMasks[r];
        if (proto == TS_PROTO_FILE) {
          let term = TS_FILE_CLOSED | TS_FILE_NULL;
          if ((cur & (~term)) != (0 as u32)) leaks += 1;
        } else if (proto == TS_PROTO_MUTEX) {
          if ((cur & (~TS_MUTEX_UNLOCKED)) != (0 as u32)) leaks += 1;
        } else if (proto == TS_PROTO_HEAP) {
          if ((this.escapedMask & ((1 as u32) << (r as u32))) != (0 as u32)) continue;
          let term = TS_HEAP_UNALLOC | TS_HEAP_FREED | TS_HEAP_ESCAPED | TS_HEAP_NULL;
          if ((cur & (~term)) != (0 as u32)) leaks += 1;
        }
      }
    }
    return leaks;
  }

  joinWith(other: TypestateEnv): TypestateEnv {
    if (this.isBot) return other.clone();
    if (other.isBot) return this.clone();
    let res = this.clone();
    res.escapedMask = this.escapedMask & other.escapedMask;
    unsafe {
      for (let i = 0; i < res.maxResources; i += 1) {
        res.stateMasks[i] = this.stateMasks[i] | other.stateMasks[i];
        res.lockAdj[i] = this.lockAdj[i] | other.lockAdj[i];
      }
    }
    return res;
  }
}

// ─── 6. Granger Reduced-Product Propagator ───────────────────────────────────
// Coordinates Interval x Octagon x Congruence x KnownBits using Granger's
// iterative decreasing-chain reduction until fixpoint (or bottom).

function grangerVarName(idx: i32): String {
  unsafe {
    let buf = alloc(16 as usize) as u8*;
    buf[0] = 118 as u8; // 'v'
    let n = idx if idx >= 0 else 0;
    let digits = alloc(12 as usize) as u8*;
    let dc = 0;
    if (n == 0) {
      digits[0] = 48 as u8;
      dc = 1;
    } else {
      let tmp = n;
      while (tmp > 0 && dc < 11) {
        digits[dc] = (48 + (tmp % 10)) as u8;
        tmp = tmp / 10;
        dc += 1;
      }
    }
    let pos = 1;
    let k = dc - 1;
    while (k >= 0) {
      buf[pos] = digits[k];
      pos += 1;
      k -= 1;
    }
    return String.new(buf as usize, pos as isize);
  }
}

export class GrangerProduct {
  numVars: i32;
  lo: i64*;
  hi: i64*;
  widths: i32*;
  signedFlags: u8*;
  kbArr: usize*;
  congArr: usize*;
  oct: Octagon;
  isBot: bool;
  lastIters: i32;

  constructor(numVars: i32, defaultWidth: i32, defaultSigned: bool) {
    let nv = numVars if numVars > 0 else 1;
    let w = defaultWidth if defaultWidth > 0 else 32;
    this.numVars = nv;
    this.oct = new Octagon(nv);
    this.isBot = false;
    this.lastIters = 0;
    let minW = widthMinI64(w, defaultSigned);
    let maxW = widthMaxI64(w, defaultSigned);
    unsafe {
      this.lo = alloc((nv as usize) * 8) as i64*;
      this.hi = alloc((nv as usize) * 8) as i64*;
      this.widths = alloc((nv as usize) * 4) as i32*;
      this.signedFlags = alloc(nv as usize) as u8*;
      this.kbArr = alloc((nv as usize) * 8) as usize*;
      this.congArr = alloc((nv as usize) * 8) as usize*;
      for (let i = 0; i < nv; i += 1) {
        this.lo[i] = minW;
        this.hi[i] = maxW;
        this.widths[i] = w;
        this.signedFlags[i] = (1 if defaultSigned else 0) as u8;
        this.kbArr[i] = kbTop(w) as usize;
        this.congArr[i] = congTop() as usize;
        // Pre-intern var names for Octagon indexing so index i matches variable i.
        this.oct.internVar(grangerVarName(i));
      }
    }
  }

  getKb(v: i32): KnownBits {
    unsafe { return this.kbArr[v] as KnownBits; }
  }

  setKb(v: i32, kb: KnownBits): void {
    if (v < 0 || v >= this.numVars) return;
    if (kb.isBot) { this.isBot = true; return; }
    unsafe {
      let cur = this.kbArr[v] as KnownBits;
      let m = kbMeet(cur, kb);
      if (m.isBot) this.isBot = true;
      else this.kbArr[v] = m as usize;
    }
  }

  getCong(v: i32): Congruence {
    unsafe { return this.congArr[v] as Congruence; }
  }

  setCong(v: i32, cg: Congruence): void {
    if (v < 0 || v >= this.numVars) return;
    if (cg.isBot) { this.isBot = true; return; }
    unsafe {
      let cur = this.congArr[v] as Congruence;
      let m = congMeet(cur, cg);
      if (m.isBot) this.isBot = true;
      else this.congArr[v] = m as usize;
    }
  }

  setInterval(v: i32, loVal: i64, hiVal: i64): void {
    if (v < 0 || v >= this.numVars) return;
    if (loVal > hiVal) { this.isBot = true; return; }
    unsafe {
      if (loVal > this.lo[v]) this.lo[v] = loVal;
      if (hiVal < this.hi[v]) this.hi[v] = hiVal;
      if (this.lo[v] > this.hi[v]) this.isBot = true;
    }
  }

  getLo(v: i32): i64 {
    if (this.isBot || v < 0 || v >= this.numVars) return 1 as i64;
    unsafe { return this.lo[v]; }
  }

  getHi(v: i32): i64 {
    if (this.isBot || v < 0 || v >= this.numVars) return 0 as i64;
    unsafe { return this.hi[v]; }
  }

  // Relational constraint helpers forwarded to Octagon.
  addDiff(v: i32, u: i32, c: i32): void {
    this.oct.addDiff(v, u, c);
  }

  addSumUpper(v: i32, u: i32, c: i32): void {
    this.oct.addSumUpper(v, u, c);
  }

  addSumLower(v: i32, u: i32, c: i32): void {
    this.oct.addSumLower(v, u, c);
  }

  // Runs Granger iterative reduced-product propagation across
  // Interval x Octagon x Congruence x KnownBits until fixpoint or bottom.
  // Returns true if state is still satisfiable (non-bottom).
  reduce(maxIters: i32): bool {
    if (this.isBot) return false;
    let limit = maxIters if maxIters > 0 else 12;
    let iter = 0;

    while (iter < limit) {
      let changed = false;
      iter += 1;

      // Phase A: per-variable Interval <-> Congruence <-> KnownBits reduction
      for (let v = 0; v < this.numVars; v += 1) {
        unsafe {
          let w = this.widths[v];
          let isSigned = this.signedFlags[v] != (0 as u8);
          let minW = widthMinI64(w, isSigned);
          let maxW = widthMaxI64(w, isSigned);
          let loV = this.lo[v];
          let hiV = this.hi[v];
          let kb = this.kbArr[v] as KnownBits;
          let cg = this.congArr[v] as Congruence;

          if (kb.isBot || cg.isBot || loV > hiV) {
            this.isBot = true;
            this.lastIters = iter;
            return false;
          }

          let origLo = loV;
          let origHi = hiV;
          let origKb = kb;
          let origCg = cg;

          // 1. Congruence -> Interval
          if (cg.stride == (0 as i64)) {
            if (cg.offset < loV || cg.offset > hiV) {
              this.isBot = true; this.lastIters = iter; return false;
            }
            loV = cg.offset;
            hiV = cg.offset;
          } else if (cg.stride > (1 as i64)) {
            let remLo = modI64(loV, cg.stride);
            if (remLo != cg.offset) {
              let step = modI64(cg.offset - remLo, cg.stride);
              if (loV > maxW - step) { this.isBot = true; this.lastIters = iter; return false; }
              loV += step;
            }
            let remHi = modI64(hiV, cg.stride);
            if (remHi != cg.offset) {
              let step = modI64(remHi - cg.offset, cg.stride);
              if (hiV < minW + step) { this.isBot = true; this.lastIters = iter; return false; }
              hiV -= step;
            }
            if (loV > hiV) { this.isBot = true; this.lastIters = iter; return false; }
          }

          // 2. Interval singleton -> Congruence & KnownBits
          if (loV == hiV) {
            cg = congMeet(cg, congConst(loV));
            if (cg.isBot) { this.isBot = true; this.lastIters = iter; return false; }
            kb = kbMeet(kb, kbConst(loV as u64, w));
            if (kb.isBot) { this.isBot = true; this.lastIters = iter; return false; }
          }

          // 3. KnownBits -> Congruence (trailing contiguous known bits)
          let known = kb.zeros | kb.ones;
          let k: i32 = 0;
          while (k < 16 && k < w && ((known >> (k as u64)) & (1 as u64)) != (0 as u64)) {
            k += 1;
          }
          if (k > 0) {
            let modVal = (1 as i64) << (k as i64);
            let remVal = (kb.ones & (((1 as u64) << (k as u64)) - (1 as u64))) as i64;
            cg = congMeet(cg, congMake(modVal, remVal));
            if (cg.isBot) { this.isBot = true; this.lastIters = iter; return false; }
          }

          // 4. Congruence -> KnownBits (power-of-two factor dividing stride)
          if (cg.stride == (0 as i64)) {
            kb = kbMeet(kb, kbConst(cg.offset as u64, w));
            if (kb.isBot) { this.isBot = true; this.lastIters = iter; return false; }
          } else if (cg.stride > (1 as i64)) {
            let tz = trailingZerosU64(cg.stride as u64, w);
            if (tz > 0) {
              let lowMask = kbWidthMask(tz);
              let lowOff = (cg.offset as u64) & lowMask;
              kb = kbMeet(kb, kbMake(lowMask & (~lowOff), lowOff, w));
              if (kb.isBot) { this.isBot = true; this.lastIters = iter; return false; }
            }
          }

          // 5. KnownBits <-> Interval
          if (!isSigned || loV >= (0 as i64)) {
            let kMin = kbMinUnsigned(kb) as i64;
            let kMax = kbMaxUnsigned(kb) as i64;
            if (kMin >= (0 as i64) && kMin > loV) loV = kMin;
            if (kMax >= (0 as i64) && kMax < hiV) hiV = kMax;
            if (loV > hiV) { this.isBot = true; this.lastIters = iter; return false; }
            kb = kbMeet(kb, kbRangeUnsigned(loV as u64, hiV as u64, w));
            if (kb.isBot) { this.isBot = true; this.lastIters = iter; return false; }
          } else {
            let sMin = kbMinSigned(kb);
            let sMax = kbMaxSigned(kb);
            if (sMin > loV) loV = sMin;
            if (sMax < hiV) hiV = sMax;
            if (loV > hiV) { this.isBot = true; this.lastIters = iter; return false; }
          }

          if (loV != origLo || hiV != origHi || !kbEquals(kb, origKb) || !congEquals(cg, origCg)) {
            this.lo[v] = loV;
            this.hi[v] = hiV;
            this.kbArr[v] = kb as usize;
            this.congArr[v] = cg as usize;
            changed = true;
          }

          // 6. Push tightened bounds into Octagon (when representable in i32 range)
          let octLim = (OCT_INF / 4) as i64;
          if (loV >= -octLim && loV <= octLim) {
            this.oct.addLower(v, loV as i32);
          }
          if (hiV >= -octLim && hiV <= octLim) {
            this.oct.addUpper(v, hiV as i32);
          }
        }
      }

      // Phase B: Strong Octagon closure (Floyd-Warshall + Mine) -> tighten Intervals
      if (!this.oct.close()) {
        this.isBot = true;
        this.lastIters = iter;
        return false;
      }

      let halfInf = OCT_INF / 2;
      for (let v = 0; v < this.numVars; v += 1) {
        unsafe {
          let ol = this.oct.lowerBound(v);
          let oh = this.oct.upperBound(v);
          if (ol > -halfInf && (ol as i64) > this.lo[v]) {
            this.lo[v] = ol as i64;
            changed = true;
          }
          if (oh < halfInf && (oh as i64) < this.hi[v]) {
            this.hi[v] = oh as i64;
            changed = true;
          }
          if (this.lo[v] > this.hi[v]) {
            this.isBot = true;
            this.lastIters = iter;
            return false;
          }
        }
      }

      if (!changed) break;
    }

    this.lastIters = iter;
    return true;
  }

  // Sound box join across Interval x Congruence x KnownBits (Octagon joined over active vars).
  joinWith(other: GrangerProduct): GrangerProduct {
    if (this.isBot) return other;
    if (other.isBot) return this;
    let nv = this.numVars if this.numVars >= other.numVars else other.numVars;
    unsafe {
      let res = new GrangerProduct(nv, this.widths[0], this.signedFlags[0] != (0 as u8));
      for (let v = 0; v < nv; v += 1) {
        if (v < this.numVars && v < other.numVars) {
          res.widths[v] = this.widths[v];
          res.signedFlags[v] = this.signedFlags[v];
          res.lo[v] = this.lo[v] if this.lo[v] < other.lo[v] else other.lo[v];
          res.hi[v] = this.hi[v] if this.hi[v] > other.hi[v] else other.hi[v];
          res.kbArr[v] = kbJoin(this.kbArr[v] as KnownBits, other.kbArr[v] as KnownBits) as usize;
          res.congArr[v] = congJoin(this.congArr[v] as Congruence, other.congArr[v] as Congruence) as usize;
        }
      }
      res.oct = this.oct.joinWith(other.oct);
      res.reduce(6);
      return res;
    }
  }
}

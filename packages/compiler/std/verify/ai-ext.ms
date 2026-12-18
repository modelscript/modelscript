// SPDX-License-Identifier: AGPL-3.0-or-later
// Extended Abstract Interpretation Domains (GC-Free, Value-Typed & Arena-Backed):
// - FloatErrorInterval: floating-point rounding error tracking
// - KnownBits64: 64-bit bit-level known-zeros / known-ones abstract domain
// - TaintKind: information-flow taint lattice with sanitization
// - TypestateDomain: finite-state protocol automaton (Open->Read->Close, Uninit->Init->Used)
// - Tvpi2: Two-Variables-Per-Inequality (a*x + b*y <= c) relational abstract store

import { stdAlloc } from "../alloc/arena";
import { fabs, fmax, fmin, isFiniteF64 } from "../math/elementary";
import { f64NegInf, f64PosInf, ivIsFinite, nextUp } from "../math/interval";

// ============================================================================
// 1. FloatErrorInterval
// ============================================================================

const FE_UNIT_F64: f64 = 1.1102230246251565e-16; // 2^-53

export struct FloatErrorInterval {
  lo: f64;
  hi: f64;
  maxErr: f64;
}

@inline
export function feConst(x: f64): FloatErrorInterval {
  return FloatErrorInterval { lo: x, hi: x, maxErr: 0.0 };
}

@inline
export function feInterval(lo: f64, hi: f64, maxErr: f64): FloatErrorInterval {
  return FloatErrorInterval { lo: lo, hi: hi, maxErr: maxErr if maxErr >= 0.0 else 0.0 };
}

export function feAdd(a: FloatErrorInterval, b: FloatErrorInterval): FloatErrorInterval {
  let rawLo: f64 = a.lo + b.lo;
  let rawHi: f64 = a.hi + b.hi;
  let mag: f64 = fmax(fabs(rawLo), fabs(rawHi));
  let rnd: f64 = nextUp(mag * FE_UNIT_F64);
  return FloatErrorInterval {
    lo: rawLo - rnd,
    hi: rawHi + rnd,
    maxErr: a.maxErr + b.maxErr + rnd
  };
}

export function feMul(a: FloatErrorInterval, b: FloatErrorInterval): FloatErrorInterval {
  let p1: f64 = a.lo * b.lo;
  let p2: f64 = a.lo * b.hi;
  let p3: f64 = a.hi * b.lo;
  let p4: f64 = a.hi * b.hi;
  let pLo: f64 = fmin(fmin(p1, p2), fmin(p3, p4));
  let pHi: f64 = fmax(fmax(p1, p2), fmax(p3, p4));

  let aMax: f64 = fmax(fabs(a.lo), fabs(a.hi));
  let bMax: f64 = fmax(fabs(b.lo), fabs(b.hi));
  let propErr: f64 = aMax * b.maxErr + bMax * a.maxErr + a.maxErr * b.maxErr;
  let mag: f64 = fmax(fabs(pLo), fabs(pHi));
  let rnd: f64 = nextUp(mag * FE_UNIT_F64);

  return FloatErrorInterval {
    lo: pLo - rnd,
    hi: pHi + rnd,
    maxErr: propErr + rnd
  };
}

// ============================================================================
// 2. KnownBits64
// ============================================================================

export struct KnownBits64 {
  zeros: u64;
  ones: u64;
}

const KB_ALL_ONES: u64 = 0xFFFFFFFFFFFFFFFF as u64;

@inline
export function kbConst(v: u64): KnownBits64 {
  return KnownBits64 { zeros: v ^ KB_ALL_ONES, ones: v };
}

@inline
export function kbTop(): KnownBits64 {
  return KnownBits64 { zeros: 0u64, ones: 0u64 };
}

@inline
export function kbBitAnd(a: KnownBits64, b: KnownBits64): KnownBits64 {
  return KnownBits64 { zeros: a.zeros | b.zeros, ones: a.ones & b.ones };
}

@inline
export function kbBitOr(a: KnownBits64, b: KnownBits64): KnownBits64 {
  return KnownBits64 { zeros: a.zeros & b.zeros, ones: a.ones | b.ones };
}

@inline
export function kbJoin(a: KnownBits64, b: KnownBits64): KnownBits64 {
  return KnownBits64 { zeros: a.zeros & b.zeros, ones: a.ones & b.ones };
}

@inline
export function kbContains(a: KnownBits64, v: u64): bool {
  if ((a.zeros & a.ones) != (0u64)) return false;
  return ((v & a.zeros) == (0u64)) && (((v ^ KB_ALL_ONES) & a.ones) == (0u64));
}

// ============================================================================
// 3. TaintKind
// ============================================================================

export enum TaintKind {
  Clean = 0,
  Sanitized = 1,
  Tainted = 2,
  Top = 3
}

export function taintJoin(a: TaintKind, b: TaintKind): TaintKind {
  let ai: i32 = a as i32;
  let bi: i32 = b as i32;
  let m: i32 = ai if ai > bi else bi;
  switch (m as TaintKind) {
    Clean => { return TaintKind.Clean; },
    Sanitized => { return TaintKind.Sanitized; },
    Tainted => { return TaintKind.Tainted; },
    _ => { return TaintKind.Top; }
  }
}

@inline
export function taintPropagate(a: TaintKind, b: TaintKind): TaintKind {
  return taintJoin(a, b);
}

export function taintSanitize(a: TaintKind): TaintKind {
  switch (a) {
    Clean => { return TaintKind.Clean; },
    Sanitized => { return TaintKind.Sanitized; },
    Tainted => { return TaintKind.Sanitized; },
    _ => { return TaintKind.Sanitized; }
  }
}

export function taintIsSafe(a: TaintKind): bool {
  switch (a) {
    Clean => { return true; },
    Sanitized => { return true; },
    _ => { return false; }
  }
}

// ============================================================================
// 4. TypestateDomain
// ============================================================================

export struct TypestateDomain {
  numStates: i32;
  numEvents: i32;
  stateMask: u32;
  hasErr: i32;
  transPtr: ptr<i32>; // numStates * numEvents -> nextState (-1 = invalid)
}

export function tsNew(numStates: i32, numEvents: i32, initState: i32): usize {
  let ns: i32 = (numStates if numStates <= 32 else 32) if numStates > 0 else 1;
  let ne: i32 = numEvents if numEvents > 0 else 1;
  let tp: usize = stdAlloc(sizeof(TypestateDomain) as i32);
  let ts: TypestateDomain = (tp as TypestateDomain);
  ts.numStates = ns;
  ts.numEvents = ne;
  ts.stateMask = ((1u32) << (initState as u32)) if (initState >= 0 && initState < ns) else (0u32);
  ts.hasErr = 0;
  ts.transPtr = stdAlloc(ns * ne * 4) as ptr<i32>;
  for (let i: i32 = 0; i < ns * ne; i += 1) {
    ts.transPtr[i] = -1;
  }
  return tp;
}

export function tsAddTransition(tsPtr: usize, fromState: i32, event: i32, toState: i32): void {
  if (tsPtr == (0usize)) return;
  let ts: TypestateDomain = (tsPtr as TypestateDomain);
  if (fromState < 0 || fromState >= ts.numStates || event < 0 || event >= ts.numEvents) return;
  if (toState < 0 || toState >= ts.numStates) return;
  ts.transPtr[fromState * ts.numEvents + event] = toState;
}

export function tsStep(tsPtr: usize, event: i32): void {
  if (tsPtr == (0usize)) return;
  let ts: TypestateDomain = (tsPtr as TypestateDomain);
  if (event < 0 || event >= ts.numEvents) {
    ts.hasErr = 1;
    ts.stateMask = 0u32;
    return;
  }
  let nextMask: u32 = 0u32;
  for (let s: i32 = 0; s < ts.numStates; s += 1) {
    let bit: u32 = (1u32) << (s as u32);
    if ((ts.stateMask & bit) != (0u32)) {
      let nextState: i32 = ts.transPtr[s * ts.numEvents + event];
      if (nextState < 0 || nextState >= ts.numStates) {
        ts.hasErr = 1;
      } else {
        nextMask = nextMask | ((1u32) << (nextState as u32));
      }
    }
  }
  ts.stateMask = nextMask;
}

export function tsJoin(aPtr: usize, bPtr: usize): usize {
  if (aPtr == (0usize)) return bPtr;
  if (bPtr == (0usize)) return aPtr;
  let a: TypestateDomain = (aPtr as TypestateDomain);
  let b: TypestateDomain = (bPtr as TypestateDomain);
  let ns: i32 = a.numStates;
  let ne: i32 = a.numEvents;
  let jp: usize = tsNew(ns, ne, 0);
  let j: TypestateDomain = (jp as TypestateDomain);
  for (let i: i32 = 0; i < ns * ne; i += 1) {
    j.transPtr[i] = a.transPtr[i];
  }
  j.stateMask = a.stateMask | b.stateMask;
  j.hasErr = 1 if (a.hasErr != 0 || b.hasErr != 0) else 0;
  return jp;
}

export function tsHasError(tsPtr: usize): bool {
  if (tsPtr == (0usize)) return true;
  let ts: TypestateDomain = (tsPtr as TypestateDomain);
  return ts.hasErr != 0;
}

export function tsInState(tsPtr: usize, state: i32): bool {
  if (tsPtr == (0usize)) return false;
  let ts: TypestateDomain = (tsPtr as TypestateDomain);
  if (state < 0 || state >= ts.numStates) return false;
  return (ts.stateMask & ((1u32) << (state as u32))) != (0u32);
}

// ============================================================================
// 5. Tvpi2 (Two-Variables-Per-Inequality: a*x_i + b*x_j <= c)
// ============================================================================

export struct Tvpi2 {
  numVars: i32;
  cap: i32;
  len: i32;
  feasible: i32;
  varI: ptr<i32>;
  varJ: ptr<i32>;
  coeffA: ptr<f64>;
  coeffB: ptr<f64>;
  rhsC: ptr<f64>;
  loPtr: ptr<f64>;
  hiPtr: ptr<f64>;
}

function tvpiGrow(t: Tvpi2): void {
  let newCap: i32 = t.cap * 2;
  let nI: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
  let nJ: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
  let nA: ptr<f64> = stdAlloc(newCap * 8) as ptr<f64>;
  let nB: ptr<f64> = stdAlloc(newCap * 8) as ptr<f64>;
  let nC: ptr<f64> = stdAlloc(newCap * 8) as ptr<f64>;
  for (let i: i32 = 0; i < t.len; i += 1) {
    nI[i] = t.varI[i];
    nJ[i] = t.varJ[i];
    nA[i] = t.coeffA[i];
    nB[i] = t.coeffB[i];
    nC[i] = t.rhsC[i];
  }
  t.varI = nI;
  t.varJ = nJ;
  t.coeffA = nA;
  t.coeffB = nB;
  t.rhsC = nC;
  t.cap = newCap;
}

@inline
function tvpiTightenVar(t: Tvpi2, idx: i32, coeff: f64, rhs: f64): bool {
  if (idx < 0 || idx >= t.numVars || fabs(coeff) <= 1.0e-15) return false;
  let bound: f64 = rhs / coeff;
  let changed: bool = false;
  if (coeff > 0.0) {
    if (bound < t.hiPtr[idx] - 1.0e-12) {
      t.hiPtr[idx] = bound;
      changed = true;
    }
  } else {
    if (bound > t.loPtr[idx] + 1.0e-12) {
      t.loPtr[idx] = bound;
      changed = true;
    }
  }
  if (t.loPtr[idx] > t.hiPtr[idx] + 1.0e-12) {
    t.feasible = 0;
  }
  return changed;
}

export function tvpiNew(numVars: i32): usize {
  let nv: i32 = numVars if numVars > 0 else 1;
  let initCap: i32 = nv * 8 if nv * 8 > 64 else 64;
  let tp: usize = stdAlloc(sizeof(Tvpi2) as i32);
  let t: Tvpi2 = (tp as Tvpi2);
  t.numVars = nv;
  t.cap = initCap;
  t.len = 0;
  t.feasible = 1;
  t.varI = stdAlloc(initCap * 4) as ptr<i32>;
  t.varJ = stdAlloc(initCap * 4) as ptr<i32>;
  t.coeffA = stdAlloc(initCap * 8) as ptr<f64>;
  t.coeffB = stdAlloc(initCap * 8) as ptr<f64>;
  t.rhsC = stdAlloc(initCap * 8) as ptr<f64>;
  t.loPtr = stdAlloc(nv * 8) as ptr<f64>;
  t.hiPtr = stdAlloc(nv * 8) as ptr<f64>;

  let nInf: f64 = f64NegInf();
  let pInf: f64 = f64PosInf();
  for (let i: i32 = 0; i < nv; i += 1) {
    t.loPtr[i] = nInf;
    t.hiPtr[i] = pInf;
  }
  return tp;
}

export function tvpiAdd(tPtr: usize, varI: i32, a: f64, varJ: i32, b: f64, c: f64): bool {
  if (tPtr == (0usize)) return false;
  let t: Tvpi2 = (tPtr as Tvpi2);
  if (t.feasible == 0) return false;
  if (!isFiniteF64(a) || !isFiniteF64(b) || !isFiniteF64(c)) return false;

  let vi: i32 = varI;
  let vj: i32 = varJ;
  let ca: f64 = a;
  let cb: f64 = b;

  if (vi == vj) {
    ca = ca + cb;
    cb = 0.0;
  }
  if (fabs(ca) <= 1.0e-15 && fabs(cb) <= 1.0e-15) {
    if (c < -1.0e-12) {
      t.feasible = 0;
      return false;
    }
    return true;
  }
  if (fabs(cb) <= 1.0e-15 || vj < 0 || vj >= t.numVars) {
    tvpiTightenVar(t, vi, ca, c);
    return t.feasible != 0;
  }
  if (fabs(ca) <= 1.0e-15 || vi < 0 || vi >= t.numVars) {
    tvpiTightenVar(t, vj, cb, c);
    return t.feasible != 0;
  }

  if (t.len >= t.cap) tvpiGrow(t);
  let k: i32 = t.len;
  t.varI[k] = vi;
  t.varJ[k] = vj;
  t.coeffA[k] = ca;
  t.coeffB[k] = cb;
  t.rhsC[k] = c;
  t.len = k + 1;
  return true;
}

function tvpiPropagateBounds(t: Tvpi2): void {
  let maxIters: i32 = 4 * t.numVars + 16;
  for (let iter: i32 = 0; iter < maxIters; iter += 1) {
    let changed: bool = false;
    for (let k: i32 = 0; k < t.len; k += 1) {
      let vi: i32 = t.varI[k];
      let vj: i32 = t.varJ[k];
      let a: f64 = t.coeffA[k];
      let b: f64 = t.coeffB[k];
      let c: f64 = t.rhsC[k];

      // Use bounds on x_j to tighten x_i: a * x_i <= c - min(b * x_j)
      let xjLim: f64 = t.loPtr[vj] if b > 0.0 else t.hiPtr[vj];
      if (ivIsFinite(xjLim)) {
        if (tvpiTightenVar(t, vi, a, c - b * xjLim)) changed = true;
        if (t.feasible == 0) return;
      }

      // Use bounds on x_i to tighten x_j: b * x_j <= c - min(a * x_i)
      let xiLim: f64 = t.loPtr[vi] if a > 0.0 else t.hiPtr[vi];
      if (ivIsFinite(xiLim)) {
        if (tvpiTightenVar(t, vj, b, c - a * xiLim)) changed = true;
        if (t.feasible == 0) return;
      }
    }
    if (!changed) break;
  }
}

export function tvpiClose(tPtr: usize): bool {
  if (tPtr == (0usize)) return false;
  let t: Tvpi2 = (tPtr as Tvpi2);
  if (t.feasible == 0) return false;

  tvpiPropagateBounds(t);
  if (t.feasible == 0) return false;

  // Pairwise Fourier-Motzkin elimination over shared pivot variables
  let origLen: i32 = t.len;
  let maxDerived: i32 = origLen + 64;
  for (let p: i32 = 0; p < origLen; p += 1) {
    for (let q: i32 = p + 1; q < origLen; q += 1) {
      let ip: i32 = t.varI[p];
      let jp: i32 = t.varJ[p];
      let ap: f64 = t.coeffA[p];
      let bp: f64 = t.coeffB[p];
      let cp: f64 = t.rhsC[p];

      let iq: i32 = t.varI[q];
      let jq: i32 = t.varJ[q];
      let aq: f64 = t.coeffA[q];
      let bq: f64 = t.coeffB[q];
      let cq: f64 = t.rhsC[q];

      // Check all 4 pivot pairings (ip==iq, ip==jq, jp==iq, jp==jq)
      let elimVar1: i32 = -1;
      let elimVar2: i32 = -1;
      let c1: f64 = 0.0;
      let c2: f64 = 0.0;
      let rhs: f64 = 0.0;
      let didElim: bool = false;

      if (ip == iq && ap * aq < 0.0) {
        let wp: f64 = fabs(aq);
        let wq: f64 = fabs(ap);
        elimVar1 = jp;
        elimVar2 = jq;
        c1 = wp * bp;
        c2 = wq * bq;
        rhs = wp * cp + wq * cq;
        didElim = true;
      } else if (ip == jq && ap * bq < 0.0) {
        let wp: f64 = fabs(bq);
        let wq: f64 = fabs(ap);
        elimVar1 = jp;
        elimVar2 = iq;
        c1 = wp * bp;
        c2 = wq * aq;
        rhs = wp * cp + wq * cq;
        didElim = true;
      } else if (jp == iq && bp * aq < 0.0) {
        let wp: f64 = fabs(aq);
        let wq: f64 = fabs(bp);
        elimVar1 = ip;
        elimVar2 = jq;
        c1 = wp * ap;
        c2 = wq * bq;
        rhs = wp * cp + wq * cq;
        didElim = true;
      } else if (jp == jq && bp * bq < 0.0) {
        let wp: f64 = fabs(bq);
        let wq: f64 = fabs(bp);
        elimVar1 = ip;
        elimVar2 = iq;
        c1 = wp * ap;
        c2 = wq * aq;
        rhs = wp * cp + wq * cq;
        didElim = true;
      }

      if (didElim) {
        if (elimVar1 == elimVar2) {
          let net: f64 = c1 + c2;
          if (fabs(net) <= 1.0e-15) {
            if (rhs < -1.0e-12) {
              t.feasible = 0;
              return false;
            }
          } else {
            tvpiTightenVar(t, elimVar1, net, rhs);
            if (t.feasible == 0) return false;
          }
        } else if (t.len < maxDerived) {
          if (!tvpiAdd(tPtr, elimVar1, c1, elimVar2, c2, rhs)) return false;
        }
      }
    }
  }

  tvpiPropagateBounds(t);
  return t.feasible != 0;
}

export function tvpiGetUpper(tPtr: usize, varIdx: i32): f64 {
  if (tPtr == (0usize)) return f64PosInf();
  let t: Tvpi2 = (tPtr as Tvpi2);
  if (varIdx < 0 || varIdx >= t.numVars) return f64PosInf();
  return t.hiPtr[varIdx];
}

export function tvpiGetLower(tPtr: usize, varIdx: i32): f64 {
  if (tPtr == (0usize)) return f64NegInf();
  let t: Tvpi2 = (tPtr as Tvpi2);
  if (varIdx < 0 || varIdx >= t.numVars) return f64NegInf();
  return t.loPtr[varIdx];
}

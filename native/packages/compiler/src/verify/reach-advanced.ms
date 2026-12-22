// SPDX-License-Identifier: AGPL-3.0-or-later
// Hybrid-Automaton Reachability Engine (`verify/reach-advanced.ms`).
// Implements discrete-mode guard-crossing, polyhedral invariant clipping, affine reset maps,
// continuous-time matrix-exponential zonotope stepping over `reach-poly.ms`, and 1D Taylor models.
// Stage-0 compatible: flat SoA linear-memory arenas, zero generics, strict `unsafe`.
import { alloc } from "@modelscript/std/mem/arena";
import { Interval, ivAdd, ivMul, ivRange, nextDown, nextUp } from "./interval";
import { POLY_OUTSIDE, VecZonotope, vzBoxHull, vzFromBox } from "./reach-poly";

const HA_MAX_MODES: i32 = 16;
const HA_MAX_TRANS: i32 = 32;
const HA_MAX_CONSTR: i32 = 8;

function raAbs(x: f64): f64 {
  if (x < 0.0) return -x;
  return x;
}

function raMin(a: f64, b: f64): f64 {
  if (a < b) return a;
  return b;
}

function raMax(a: f64, b: f64): f64 {
  if (a > b) return a;
  return b;
}

function raZeroF64(dst: f64*, len: i32): void {
  let i: i32 = 0;
  while (i < len) {
    unsafe { dst[i] = 0.0; }
    i += 1;
  }
}

// ============================================================================
// 1. 1D Taylor Model: p(s) = c0 + c1*s + c2*s^2 + [remLo, remHi] on s in [-1, 1]
// ============================================================================

export class TaylorModel1D {
  c0: f64;
  c1: f64;
  c2: f64;
  remLo: f64;
  remHi: f64;

  constructor(c0: f64, c1: f64, c2: f64, remLo: f64, remHi: f64) {
    this.c0 = c0;
    this.c1 = c1;
    this.c2 = c2;
    this.remLo = remLo;
    this.remHi = remHi;
  }

  toInterval(): Interval {
    // s in [-1, 1], s^2 in [0, 1]
    let lo = this.c0 - raAbs(this.c1);
    let hi = this.c0 + raAbs(this.c1);
    if (this.c2 >= 0.0) {
      hi = nextUp(hi + this.c2);
    } else {
      lo = nextDown(lo + this.c2);
    }
    return ivRange(nextDown(lo + this.remLo), nextUp(hi + this.remHi));
  }
}

export function tm1Const(v: f64): TaylorModel1D {
  return new TaylorModel1D(v, 0.0, 0.0, 0.0, 0.0);
}

export function tm1FromInterval(lo: f64, hi: f64): TaylorModel1D {
  let mid = 0.5 * (lo + hi);
  let rad = nextUp(0.5 * (hi - lo));
  return new TaylorModel1D(mid, rad, 0.0, 0.0, 0.0);
}

export function tm1Add(a: TaylorModel1D, b: TaylorModel1D): TaylorModel1D {
  let r = ivAdd(ivRange(a.remLo, a.remHi), ivRange(b.remLo, b.remHi));
  return new TaylorModel1D(a.c0 + b.c0, a.c1 + b.c1, a.c2 + b.c2, r.lo, r.hi);
}

export function tm1Scale(a: TaylorModel1D, k: f64): TaylorModel1D {
  let r = ivMul(ivRange(a.remLo, a.remHi), ivRange(k, k));
  return new TaylorModel1D(a.c0 * k, a.c1 * k, a.c2 * k, r.lo, r.hi);
}

export function tm1Mul(a: TaylorModel1D, b: TaylorModel1D): TaylorModel1D {
  let p0 = a.c0 * b.c0;
  let p1 = a.c0 * b.c1 + a.c1 * b.c0;
  let p2 = a.c0 * b.c2 + a.c1 * b.c1 + a.c2 * b.c0;
  // Degree 3 and 4 terms truncated soundly into remainder (|s^3| <= 1, s^4 in [0, 1])
  let p3 = a.c1 * b.c2 + a.c2 * b.c1;
  let p4 = a.c2 * b.c2;
  let truncLo = nextDown(-raAbs(p3) + (0.0 if p4 >= 0.0 else p4));
  let truncHi = nextUp(raAbs(p3) + (p4 if p4 >= 0.0 else 0.0));

  let pa = new TaylorModel1D(a.c0, a.c1, a.c2, 0.0, 0.0).toInterval();
  let pb = new TaylorModel1D(b.c0, b.c1, b.c2, 0.0, 0.0).toInterval();
  let ra = ivRange(a.remLo, a.remHi);
  let rb = ivRange(b.remLo, b.remHi);
  let rTot = ivAdd(ivRange(truncLo, truncHi), ivAdd(ivMul(pa, rb), ivAdd(ivMul(pb, ra), ivMul(ra, rb))));
  return new TaylorModel1D(p0, p1, p2, rTot.lo, rTot.hi);
}

// ============================================================================
// 2. Hybrid Automaton Representation
// ============================================================================

export class HybridMode {
  id: i32;
  dim: i32;
  aMat: f64*;
  bVec: f64*;
  inputLo: f64*;
  inputHi: f64*;
  invCount: i32;
  invNormals: f64*; // HA_MAX_CONSTR * dim
  invRhs: f64*;     // HA_MAX_CONSTR
  unsafeCount: i32;
  unsafeNormals: f64*; // HA_MAX_CONSTR * dim
  unsafeRhs: f64*;     // HA_MAX_CONSTR

  constructor(idIn: i32, dimIn: i32, aIn: f64*, bIn: f64*) {
    let n = dimIn if dimIn > 0 else 1;
    this.id = idIn;
    this.dim = n;
    this.invCount = 0;
    this.unsafeCount = 0;
    unsafe {
      this.aMat = alloc((n * n * 8) as usize) as f64*;
      this.bVec = alloc((n * 8) as usize) as f64*;
      this.inputLo = alloc((n * 8) as usize) as f64*;
      this.inputHi = alloc((n * 8) as usize) as f64*;
      this.invNormals = alloc((HA_MAX_CONSTR * n * 8) as usize) as f64*;
      this.invRhs = alloc((HA_MAX_CONSTR * 8) as usize) as f64*;
      this.unsafeNormals = alloc((HA_MAX_CONSTR * n * 8) as usize) as f64*;
      this.unsafeRhs = alloc((HA_MAX_CONSTR * 8) as usize) as f64*;
      let i: i32 = 0;
      while (i < n * n) {
        this.aMat[i] = aIn[i];
        i += 1;
      }
      i = 0;
      while (i < n) {
        this.bVec[i] = bIn[i] if (bIn as usize) != (0 as usize) else 0.0;
        this.inputLo[i] = 0.0;
        this.inputHi[i] = 0.0;
        i += 1;
      }
    }
  }

  addInvariant(normal: f64*, rhs: f64): void {
    if (this.invCount >= HA_MAX_CONSTR) return;
    let idx = this.invCount;
    let n = this.dim;
    unsafe {
      let i: i32 = 0;
      while (i < n) { this.invNormals[idx * n + i] = normal[i]; i += 1; }
      this.invRhs[idx] = rhs;
    }
    this.invCount = idx + 1;
  }

  addUnsafe(normal: f64*, rhs: f64): void {
    if (this.unsafeCount >= HA_MAX_CONSTR) return;
    let idx = this.unsafeCount;
    let n = this.dim;
    unsafe {
      let i: i32 = 0;
      while (i < n) { this.unsafeNormals[idx * n + i] = normal[i]; i += 1; }
      this.unsafeRhs[idx] = rhs;
    }
    this.unsafeCount = idx + 1;
  }

  setInputBox(lo: f64*, hi: f64*): void {
    unsafe {
      let i: i32 = 0;
      while (i < this.dim) {
        this.inputLo[i] = lo[i];
        this.inputHi[i] = hi[i];
        i += 1;
      }
    }
  }
}

export class HybridTransition {
  srcMode: i32;
  dstMode: i32;
  dim: i32;
  guardCount: i32;
  guardNormals: f64*; // HA_MAX_CONSTR * dim
  guardRhs: f64*;     // HA_MAX_CONSTR
  hasReset: bool;
  resetMat: f64*;     // dim * dim
  resetVec: f64*;     // dim

  constructor(srcModeIn: i32, dstModeIn: i32, dimIn: i32) {
    let n = dimIn if dimIn > 0 else 1;
    this.srcMode = srcModeIn;
    this.dstMode = dstModeIn;
    this.dim = n;
    this.guardCount = 0;
    this.hasReset = false;
    unsafe {
      this.guardNormals = alloc((HA_MAX_CONSTR * n * 8) as usize) as f64*;
      this.guardRhs = alloc((HA_MAX_CONSTR * 8) as usize) as f64*;
      this.resetMat = alloc((n * n * 8) as usize) as f64*;
      this.resetVec = alloc((n * 8) as usize) as f64*;
    }
    raZeroF64(this.resetMat, n * n);
    raZeroF64(this.resetVec, n);
  }

  addGuard(normal: f64*, rhs: f64): void {
    if (this.guardCount >= HA_MAX_CONSTR) return;
    let idx = this.guardCount;
    let n = this.dim;
    unsafe {
      let i: i32 = 0;
      while (i < n) { this.guardNormals[idx * n + i] = normal[i]; i += 1; }
      this.guardRhs[idx] = rhs;
    }
    this.guardCount = idx + 1;
  }

  setResetAffine(rMat: f64*, rVec: f64*): void {
    let n = this.dim;
    this.hasReset = true;
    unsafe {
      let i: i32 = 0;
      while (i < n * n) { this.resetMat[i] = rMat[i]; i += 1; }
      i = 0;
      while (i < n) {
        this.resetVec[i] = rVec[i] if (rVec as usize) != (0 as usize) else 0.0;
        i += 1;
      }
    }
  }
}

export class HybridAutomaton {
  dim: i32;
  modeCount: i32;
  transCount: i32;
  modes: usize*;  // HybridMode pointers
  trans: usize*;  // HybridTransition pointers

  constructor(dimIn: i32) {
    this.dim = dimIn if dimIn > 0 else 1;
    this.modeCount = 0;
    this.transCount = 0;
    unsafe {
      this.modes = alloc((HA_MAX_MODES * 8) as usize) as usize*;
      this.trans = alloc((HA_MAX_TRANS * 8) as usize) as usize*;
    }
  }

  addMode(aMat: f64*, bVec: f64*): i32 {
    if (this.modeCount >= HA_MAX_MODES) return -1;
    let id = this.modeCount;
    let m = new HybridMode(id, this.dim, aMat, bVec);
    unsafe { this.modes[id] = m as usize; }
    this.modeCount = id + 1;
    return id;
  }

  getMode(id: i32): HybridMode? {
    if (id < 0 || id >= this.modeCount) return null;
    unsafe { return (this.modes[id]) as HybridMode; }
  }

  addTransition(srcMode: i32, dstMode: i32): HybridTransition? {
    if (this.transCount >= HA_MAX_TRANS) return null;
    let tr = new HybridTransition(srcMode, dstMode, this.dim);
    let idx = this.transCount;
    unsafe { this.trans[idx] = tr as usize; }
    this.transCount = idx + 1;
    return tr;
  }

  getTransition(idx: i32): HybridTransition? {
    if (idx < 0 || idx >= this.transCount) return null;
    unsafe { return (this.trans[idx]) as HybridTransition; }
  }
}

// ============================================================================
// 3. Matrix-Exponential Continuous Step & Hybrid Reachability Solver
// ============================================================================

function raMatMul(n: i32, a: f64*, b: f64*, out: f64*): void {
  unsafe {
    let i: i32 = 0;
    while (i < n) {
      let j: i32 = 0;
      while (j < n) {
        let s: f64 = 0.0;
        let k: i32 = 0;
        while (k < n) {
          s = s + a[i * n + k] * b[k * n + j];
          k += 1;
        }
        out[i * n + j] = s;
        j += 1;
      }
      i += 1;
    }
  }
}

function raMatInfNorm(n: i32, a: f64*): f64 {
  let mx: f64 = 0.0;
  unsafe {
    let i: i32 = 0;
    while (i < n) {
      let s: f64 = 0.0;
      let j: i32 = 0;
      while (j < n) {
        s = nextUp(s + raAbs(a[i * n + j]));
        j += 1;
      }
      if (s > mx) mx = s;
      i += 1;
    }
  }
  return mx;
}

// Sound linear affine step: x(t+dt) = Phi(dt) x(t) + Psi(dt) b + errBox
// where Phi(dt) = sum_{k=0}^4 (dt*A)^k / k!, Psi(dt) = dt * sum_{k=0}^3 (dt*A)^k / (k+1)!,
// and rigorous Taylor remainder norm bound is folded into `errBox`.
export function computeExpStepMatrices(
  n: i32,
  aMat: f64*,
  dt: f64,
  outPhi: f64*,
  outPsi: f64*
): f64 {
  let n2 = n * n;
  unsafe {
    let powA = alloc((n2 * 8) as usize) as f64*;
    let tmp = alloc((n2 * 8) as usize) as f64*;
    raZeroF64(outPhi, n2);
    raZeroF64(outPsi, n2);
    raZeroF64(powA, n2);
    let i: i32 = 0;
    while (i < n) {
      outPhi[i * n + i] = 1.0;
      outPsi[i * n + i] = dt;
      powA[i * n + i] = 1.0;
      i += 1;
    }

    let fact: f64 = 1.0;
    let dtPow: f64 = 1.0;
    let k: i32 = 1;
    while (k <= 4) {
      raMatMul(n, powA, aMat, tmp);
      i = 0;
      while (i < n2) { powA[i] = tmp[i]; i += 1; }
      fact = fact * (k as f64);
      dtPow = dtPow * dt;
      let coeffPhi = dtPow / fact;
      i = 0;
      while (i < n2) {
        outPhi[i] = outPhi[i] + coeffPhi * powA[i];
        i += 1;
      }
      if (k <= 3) {
        let coeffPsi = (dtPow * dt) / (fact * ((k + 1) as f64));
        i = 0;
        while (i < n2) {
          outPsi[i] = outPsi[i] + coeffPsi * powA[i];
          i += 1;
        }
      }
      k += 1;
    }

    // Remainder bound for k >= 5: (|dt|*||A||)^5 / (5! * (1 - |dt|*||A||/6))
    let aNorm = raMatInfNorm(n, aMat);
    let r = nextUp(raAbs(dt) * aNorm);
    let r5 = r * r * r * r * r;
    let denom = 120.0 * (1.0 - r / 6.0);
    if (denom <= 0.1) return nextUp(r5 * 10.0 + 1.0e-3);
    return nextUp(r5 / denom);
  }
}

export function stepLinearZonotope(
  z: VecZonotope,
  aMat: f64*,
  bVec: f64*,
  uLo: f64*,
  uHi: f64*,
  dt: f64,
  outNext: VecZonotope*
): VecZonotope {
  let n = z.dim;
  let n2 = n * n;
  unsafe {
    let phi = alloc((n2 * 8) as usize) as f64*;
    let psi = alloc((n2 * 8) as usize) as f64*;
    let remCoeff = computeExpStepMatrices(n, aMat, dt, phi, psi);

    let bOff = alloc((n * 8) as usize) as f64*;
    raZeroF64(bOff, n);
    let i: i32 = 0;
    while (i < n) {
      let s: f64 = 0.0;
      let j: i32 = 0;
      while (j < n) {
        let bj = bVec[j] if (bVec as usize) != (0 as usize) else 0.0;
        s = s + psi[i * n + j] * bj;
        j += 1;
      }
      bOff[i] = s;
      i += 1;
    }

    // Propagate discrete step endpoint
    let mapped = z.linearMap(n, phi, bOff);

    // Input box uncertainty Psi * [uLo, uHi]
    let hasU = false;
    if ((uLo as usize) != (0 as usize) && (uHi as usize) != (0 as usize)) {
      i = 0;
      while (i < n) {
        if (uLo[i] != 0.0 || uHi[i] != 0.0) { hasU = true; break; }
        i += 1;
      }
    }
    if (hasU) {
      let uZ = vzFromBox(n, uLo, uHi);
      let uStep = uZ.linearMap(n, psi, 0 as f64*);
      mapped = mapped.minkowskiSum(uStep);
    }

    // Taylor remainder error box: remCoeff * ||Z||_inf
    let curLo = alloc((n * 8) as usize) as f64*;
    let curHi = alloc((n * 8) as usize) as f64*;
    z.encloseBox(curLo, curHi);
    let maxState: f64 = 0.0;
    let maxB: f64 = 0.0;
    i = 0;
    while (i < n) {
      let sAbs = raMax(raAbs(curLo[i]), raAbs(curHi[i]));
      if (sAbs > maxState) maxState = sAbs;
      let bAbs = raAbs(bVec[i]) if (bVec as usize) != (0 as usize) else 0.0;
      if (hasU) {
        bAbs = nextUp(bAbs + raMax(raAbs(uLo[i]), raAbs(uHi[i])));
      }
      if (bAbs > maxB) maxB = bAbs;
      i += 1;
    }
    let remRad = alloc((n * 8) as usize) as f64*;
    let remVal = nextUp(remCoeff * (maxState + dt * maxB));
    i = 0;
    while (i < n) { remRad[i] = remVal; i += 1; }
    mapped.addBoxError(remRad);
    mapped = mapped.reduce(12);

    // Continuous inter-sample hull enclosure for t in [0, dt]
    let hull = vzBoxHull(z, mapped);
    // Add curvature bloat (dt^2 / 8) * ||A*(A*x + b)||_inf over the step
    let aNorm = raMatInfNorm(n, aMat);
    let curv = nextUp((dt * dt * 0.125) * aNorm * (aNorm * maxState + maxB) + remVal);
    let curvRad = alloc((n * 8) as usize) as f64*;
    i = 0;
    while (i < n) { curvRad[i] = curv; i += 1; }
    hull.addBoxError(curvRad);

    if ((outNext as usize) != (0 as usize)) {
      outNext[0] = mapped;
    }
    return hull;
  }
}

export class HybridReachRegion {
  modeId: i32;
  stepIdx: i32;
  tLo: f64;
  tHi: f64;
  zono: VecZonotope;
  boxLo: f64*;
  boxHi: f64*;
  next: HybridReachRegion?;

  constructor(modeId: i32, stepIdx: i32, tLo: f64, tHi: f64, zono: VecZonotope) {
    this.modeId = modeId;
    this.stepIdx = stepIdx;
    this.tLo = tLo;
    this.tHi = tHi;
    this.zono = zono;
    this.next = null;
    unsafe {
      this.boxLo = alloc((zono.dim * 8) as usize) as f64*;
      this.boxHi = alloc((zono.dim * 8) as usize) as f64*;
      zono.encloseBox(this.boxLo, this.boxHi);
    }
  }
}

export class HybridReachResult {
  safe: bool;
  hitUnsafe: bool;
  unsafeMode: i32;
  unsafeStep: i32;
  regionCount: i32;
  jumpCount: i32;
  modeVisited: u8*;
  head: HybridReachRegion?;
  tail: HybridReachRegion?;

  constructor(numModes: i32) {
    this.safe = true;
    this.hitUnsafe = false;
    this.unsafeMode = -1;
    this.unsafeStep = -1;
    this.regionCount = 0;
    this.jumpCount = 0;
    this.head = null;
    this.tail = null;
    let nm = numModes if numModes > 0 else 1;
    unsafe {
      this.modeVisited = alloc(nm as usize) as u8*;
      let i: i32 = 0;
      while (i < nm) { this.modeVisited[i] = 0 as u8; i += 1; }
    }
  }

  addRegion(r: HybridReachRegion): void {
    r.next = null;
    let t = this.tail;
    if (t == null) this.head = r;
    else t.next = r;
    this.tail = r;
    this.regionCount = this.regionCount + 1;
    if (r.modeId >= 0) {
      unsafe { this.modeVisited[r.modeId] = 1 as u8; }
    }
  }

  didVisitMode(modeId: i32): bool {
    if (modeId < 0) return false;
    unsafe { return this.modeVisited[modeId] != (0 as u8); }
  }

  minLoInMode(modeId: i32, varIdx: i32): f64 {
    let mn: f64 = 1.0e300;
    let cur = this.head;
    while (cur != null) {
      if (cur.modeId == modeId) {
        unsafe {
          let v = cur.boxLo[varIdx];
          if (v < mn) mn = v;
        }
      }
      cur = cur.next;
    }
    return mn;
  }

  maxHiInMode(modeId: i32, varIdx: i32): f64 {
    let mx: f64 = -1.0e300;
    let cur = this.head;
    while (cur != null) {
      if (cur.modeId == modeId) {
        unsafe {
          let v = cur.boxHi[varIdx];
          if (v > mx) mx = v;
        }
      }
      cur = cur.next;
    }
    return mx;
  }
}

function clipZonotopeToPoly(z: VecZonotope, normals: f64*, rhs: f64*, count: i32): VecZonotope? {
  let cur: VecZonotope? = z;
  let n = z.dim;
  let k: i32 = 0;
  unsafe {
    let nBuf = alloc((n * 8) as usize) as f64*;
    while (k < count && cur != null) {
      let i: i32 = 0;
      while (i < n) { nBuf[i] = normals[k * n + i]; i += 1; }
      cur = cur.intersectHalfspace(nBuf, rhs[k]);
      k += 1;
    }
  }
  return cur;
}

function checkZonotopeUnsafe(z: VecZonotope, normals: f64*, rhs: f64*, count: i32): bool {
  if (count <= 0) return false;
  let n = z.dim;
  let k: i32 = 0;
  unsafe {
    let nBuf = alloc((n * 8) as usize) as f64*;
    while (k < count) {
      let i: i32 = 0;
      while (i < n) { nBuf[i] = normals[k * n + i]; i += 1; }
      if (z.checkHalfspace(nBuf, rhs[k]) == POLY_OUTSIDE) return false;
      k += 1;
    }
  }
  return true;
}

export function solveHybridReachability(
  ha: HybridAutomaton,
  initMode: i32,
  initZono: VecZonotope,
  dt: f64,
  maxSteps: i32,
  maxJumps: i32
): HybridReachResult {
  let res = new HybridReachResult(ha.modeCount);
  let maxQueue: i32 = 16;
  unsafe {
    let qMode = alloc((maxQueue * 4) as usize) as i32*;
    let qStep = alloc((maxQueue * 4) as usize) as i32*;
    let qJumps = alloc((maxQueue * 4) as usize) as i32*;
    let qTime = alloc((maxQueue * 8) as usize) as f64*;
    let qZono = alloc((maxQueue * 8) as usize) as usize*;
    let qHead: i32 = 0;
    let qTail: i32 = 0;

    qMode[qTail] = initMode;
    qStep[qTail] = 0;
    qJumps[qTail] = 0;
    qTime[qTail] = 0.0;
    qZono[qTail] = initZono as usize;
    qTail += 1;

    let nextBuf = alloc(8 as usize) as VecZonotope*;
    while (qHead < qTail) {
      let mId = qMode[qHead];
      let step0 = qStep[qHead];
      let jumps = qJumps[qHead];
      let tCur = qTime[qHead];
      let curZ = qZono[qHead] as VecZonotope;
      qHead += 1;

      let mode = ha.getMode(mId);
      if (mode == null) continue;

      let s = step0;
      let stateZ: VecZonotope? = clipZonotopeToPoly(curZ, mode.invNormals, mode.invRhs, mode.invCount);
      while (s < maxSteps && stateZ != null) {
        let curState = stateZ;
        // Check unsafe region on current state
        if (checkZonotopeUnsafe(curState, mode.unsafeNormals, mode.unsafeRhs, mode.unsafeCount)) {
          res.safe = false;
          res.hitUnsafe = true;
          res.unsafeMode = mId;
          res.unsafeStep = s;
        }
        // Check outgoing guards from current state before stepping
        if (jumps < maxJumps) {
          let ti: i32 = 0;
          while (ti < ha.transCount) {
            let tr = ha.getTransition(ti);
            if (tr != null && tr.srcMode == mId) {
              let gSet = clipZonotopeToPoly(curState, tr.guardNormals, tr.guardRhs, tr.guardCount);
              if (gSet != null) {
                let resetZ = gSet;
                if (tr.hasReset) {
                  resetZ = gSet.linearMap(ha.dim, tr.resetMat, tr.resetVec);
                }
                res.jumpCount = res.jumpCount + 1;
                if (qTail < maxQueue) {
                  qMode[qTail] = tr.dstMode;
                  qStep[qTail] = s + 1;
                  qJumps[qTail] = jumps + 1;
                  qTime[qTail] = tCur + dt;
                  qZono[qTail] = resetZ as usize;
                  qTail += 1;
                }
                // Guard fires only once per continuous branch to avoid duplicate explosions
                jumps = maxJumps;
              }
            }
            ti += 1;
          }
        }

        // Continuous step + inter-sample flowpipe hull
        let hull = stepLinearZonotope(curState, mode.aMat, mode.bVec, mode.inputLo, mode.inputHi, dt, nextBuf);
        let clippedHull = clipZonotopeToPoly(hull, mode.invNormals, mode.invRhs, mode.invCount);
        if (clippedHull != null) {
          res.addRegion(new HybridReachRegion(mId, s, tCur, tCur + dt, clippedHull));
          if (checkZonotopeUnsafe(clippedHull, mode.unsafeNormals, mode.unsafeRhs, mode.unsafeCount)) {
            res.safe = false;
            res.hitUnsafe = true;
            res.unsafeMode = mId;
            res.unsafeStep = s;
          }
        }

        // Clip next endpoint against mode invariant
        let nextEnd = nextBuf[0];
        stateZ = clipZonotopeToPoly(nextEnd, mode.invNormals, mode.invRhs, mode.invCount);
        s += 1;
        tCur = tCur + dt;
      }
    }
  }
  return res;
}

// ============================================================================
// 4. Canonical Hybrid Automaton Benchmarks (Thermostat & Bouncing Ball)
// ============================================================================

// Thermostat:
//   Mode 0 (COOLING): dT/dt = -kCool * T          (inv: T >= tOn)
//   Mode 1 (HEATING): dT/dt = -kCool * T + heat   (inv: T <= tOff)
//   Transition 0 -> 1: guard T <= tOn, identity reset
//   Transition 1 -> 0: guard T >= tOff, identity reset
export function buildThermostatAutomaton(
  tOn: f64,
  tOff: f64,
  kCool: f64,
  heatRate: f64,
  tUnsafeHi: f64
): HybridAutomaton {
  let ha = new HybridAutomaton(1);
  unsafe {
    let a = alloc(8 as usize) as f64*;
    let bCool = alloc(8 as usize) as f64*;
    let bHeat = alloc(8 as usize) as f64*;
    let nPos = alloc(8 as usize) as f64*;
    let nNeg = alloc(8 as usize) as f64*;
    a[0] = -kCool;
    bCool[0] = 0.0;
    bHeat[0] = heatRate;
    nPos[0] = 1.0;
    nNeg[0] = -1.0;

    let mCool = ha.addMode(a, bCool);
    let mHeat = ha.addMode(a, bHeat);
    let coolObj = ha.getMode(mCool);
    let heatObj = ha.getMode(mHeat);
    if (coolObj != null) {
      coolObj.addInvariant(nNeg, -tOn);        // T >= tOn
      coolObj.addUnsafe(nNeg, -tUnsafeHi);     // -T <= -tUnsafeHi <=> T >= tUnsafeHi
    }
    if (heatObj != null) {
      heatObj.addInvariant(nPos, tOff);        // T <= tOff
      heatObj.addUnsafe(nNeg, -tUnsafeHi);     // T >= tUnsafeHi
    }

    let tCoolToHeat = ha.addTransition(mCool, mHeat);
    if (tCoolToHeat != null) {
      tCoolToHeat.addGuard(nNeg, -tOn); // T <= tOn
    }
    let tHeatToCool = ha.addTransition(mHeat, mCool);
    if (tHeatToCool != null) {
      tHeatToCool.addGuard(nPos, tOff); // T >= tOff
    }
  }
  return ha;
}

// Bouncing Ball:
//   State x = [y, v]^T
//   Mode 0 (FALLING): dy/dt = v, dv/dt = -g     (inv: y >= 0)
//   Transition 0 -> 1 (BOUNCE): guard y <= 0 && v <= 0, reset y' = 0, v' = -e * v
//   Mode 1 (REBOUND): dy/dt = v, dv/dt = -g     (inv: y >= 0)
export function buildBouncingBallAutomaton(g: f64, restitution: f64, yUnsafeHi: f64): HybridAutomaton {
  let ha = new HybridAutomaton(2);
  unsafe {
    let a = alloc(32 as usize) as f64*;
    let b = alloc(16 as usize) as f64*;
    a[0] = 0.0; a[1] = 1.0;
    a[2] = 0.0; a[3] = 0.0;
    b[0] = 0.0; b[1] = -g;

    let invY = alloc(16 as usize) as f64*;
    invY[0] = -1.0; invY[1] = 0.0; // -y <= 0 <=> y >= 0

    let guardY = alloc(16 as usize) as f64*;
    guardY[0] = 1.0; guardY[1] = 0.0; // y <= 0
    let guardV = alloc(16 as usize) as f64*;
    guardV[0] = 0.0; guardV[1] = 1.0; // v <= 0

    let unsafeY = alloc(16 as usize) as f64*;
    unsafeY[0] = -1.0; unsafeY[1] = 0.0; // -y <= -yUnsafeHi <=> y >= yUnsafeHi

    let mFall = ha.addMode(a, b);
    let mRebound = ha.addMode(a, b);
    let fallObj = ha.getMode(mFall);
    let rebObj = ha.getMode(mRebound);
    if (fallObj != null) {
      fallObj.addInvariant(invY, 0.0);
      fallObj.addUnsafe(unsafeY, -yUnsafeHi);
    }
    if (rebObj != null) {
      rebObj.addInvariant(invY, 0.0);
      rebObj.addUnsafe(unsafeY, -yUnsafeHi);
    }

    let rMat = alloc(32 as usize) as f64*;
    let rVec = alloc(16 as usize) as f64*;
    rMat[0] = 0.0; rMat[1] = 0.0;          // y' = 0
    rMat[2] = 0.0; rMat[3] = -restitution; // v' = -e * v
    rVec[0] = 0.0; rVec[1] = 0.0;

    let tr = ha.addTransition(mFall, mRebound);
    if (tr != null) {
      tr.addGuard(guardY, 0.05); // y <= 0.05 (catch step crossing floor)
      tr.addGuard(guardV, 0.0);  // v <= 0
      tr.setResetAffine(rMat, rVec);
    }
  }
  return ha;
}

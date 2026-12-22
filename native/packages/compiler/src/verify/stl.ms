// SPDX-License-Identifier: AGPL-3.0-or-later
// Signal Temporal Logic (STL) Quantitative Robustness Monitor (`verify/stl.ms`).
// Supports atomic predicates (`<=, <, >=, >, ==`), boolean connectives (`NOT, AND, OR, IMPLIES`),
// bounded temporal operators (`G_[a,b]`, `F_[a,b]`, `U_[a,b]`), piecewise-linear dense-time
// interpolation, and sound interval-valued quantitative monitoring over flowpipe enclosures.
// Stage-0 compatible: flat SoA linear-memory arenas, zero generics, strict `unsafe`.
import { alloc } from "@modelscript/std/mem/arena";
import { f64NegInf, f64PosInf, Interval, ivRange } from "./interval";

export const STL_OP_PRED: i32 = 0;
export const STL_OP_NOT: i32 = 1;
export const STL_OP_AND: i32 = 2;
export const STL_OP_OR: i32 = 3;
export const STL_OP_ALWAYS: i32 = 4;
export const STL_OP_EVENTUALLY: i32 = 5;
export const STL_OP_UNTIL: i32 = 6;

export const STL_CMP_LE: i32 = 0;
export const STL_CMP_LT: i32 = 1;
export const STL_CMP_GE: i32 = 2;
export const STL_CMP_GT: i32 = 3;
export const STL_CMP_EQ: i32 = 4;

export const STL_VIOLATED: i32 = -1;
export const STL_BOUNDARY: i32 = 0;
export const STL_SATISFIED: i32 = 1;

function stlAbs(x: f64): f64 {
  if (x < 0.0) return -x;
  return x;
}

function stlMin(a: f64, b: f64): f64 {
  if (a < b) return a;
  return b;
}

function stlMax(a: f64, b: f64): f64 {
  if (a > b) return a;
  return b;
}

export function stlClassifyRob(robustness: f64): i32 {
  if (robustness > 0.0) return STL_SATISFIED;
  if (robustness < 0.0) return STL_VIOLATED;
  return STL_BOUNDARY;
}

export function stlPredRobustness(cmp: i32, val: f64, threshold: f64): f64 {
  if (cmp == STL_CMP_LE || cmp == STL_CMP_LT) return threshold - val;
  if (cmp == STL_CMP_GE || cmp == STL_CMP_GT) return val - threshold;
  return -stlAbs(val - threshold);
}

// ============================================================================
// 1. Sampled Signal Trace (piecewise-linear dense-time interpolation)
// ============================================================================

export class StlTrace {
  numVars: i32;
  numSteps: i32;
  times: f64*;
  vals: f64*; // flat [varIdx * numSteps + stepIdx]

  constructor(numVarsIn: i32, numStepsIn: i32, timesIn: f64*, valsIn: f64*) {
    this.numVars = numVarsIn if numVarsIn > 0 else 1;
    this.numSteps = numStepsIn if numStepsIn > 0 else 0;
    this.times = timesIn;
    this.vals = valsIn;
  }

  sampleAt(varIdx: i32, t: f64): f64 {
    if (this.numSteps <= 0 || varIdx < 0 || varIdx >= this.numVars) return 0.0;
    let base = varIdx * this.numSteps;
    unsafe {
      if (t <= this.times[0]) return this.vals[base];
      if (t >= this.times[this.numSteps - 1]) return this.vals[base + this.numSteps - 1];
      let lo: i32 = 0;
      let hi: i32 = this.numSteps - 1;
      while (lo <= hi) {
        let mid = (lo + hi) >> 1;
        if (this.times[mid] <= t) {
          if (mid == this.numSteps - 1 || this.times[mid + 1] > t) {
            let t0 = this.times[mid];
            let t1 = this.times[mid + 1];
            let v0 = this.vals[base + mid];
            let v1 = this.vals[base + mid + 1];
            if (stlAbs(t1 - t0) < 1.0e-12) return v0;
            return v0 + ((t - t0) / (t1 - t0)) * (v1 - v0);
          }
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      return this.vals[base];
    }
  }
}

// ============================================================================
// 2. Interval-Valued Signal Trace (for flowpipe / uncertain signal monitoring)
// ============================================================================

export class StlIntervalTrace {
  numVars: i32;
  numSteps: i32;
  times: f64*;
  loVals: f64*; // flat [varIdx * numSteps + stepIdx]
  hiVals: f64*; // flat [varIdx * numSteps + stepIdx]

  constructor(numVarsIn: i32, numStepsIn: i32, timesIn: f64*, loIn: f64*, hiIn: f64*) {
    this.numVars = numVarsIn if numVarsIn > 0 else 1;
    this.numSteps = numStepsIn if numStepsIn > 0 else 0;
    this.times = timesIn;
    this.loVals = loIn;
    this.hiVals = hiIn;
  }

  sampleIntervalAt(varIdx: i32, t: f64): Interval {
    if (this.numSteps <= 0 || varIdx < 0 || varIdx >= this.numVars) {
      return ivRange(f64NegInf(), f64PosInf());
    }
    let base = varIdx * this.numSteps;
    unsafe {
      if (t <= this.times[0]) return ivRange(this.loVals[base], this.hiVals[base]);
      if (t >= this.times[this.numSteps - 1]) {
        let e = base + this.numSteps - 1;
        return ivRange(this.loVals[e], this.hiVals[e]);
      }
      let lo: i32 = 0;
      let hi: i32 = this.numSteps - 1;
      while (lo <= hi) {
        let mid = (lo + hi) >> 1;
        if (this.times[mid] <= t) {
          if (mid == this.numSteps - 1 || this.times[mid + 1] > t) {
            let t0 = this.times[mid];
            let t1 = this.times[mid + 1];
            let l0 = this.loVals[base + mid];
            let l1 = this.loVals[base + mid + 1];
            let h0 = this.hiVals[base + mid];
            let h1 = this.hiVals[base + mid + 1];
            if (stlAbs(t1 - t0) < 1.0e-12) return ivRange(stlMin(l0, l1), stlMax(h0, h1));
            let alpha = (t - t0) / (t1 - t0);
            return ivRange(l0 + alpha * (l1 - l0), h0 + alpha * (h1 - h0));
          }
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      return ivRange(this.loVals[base], this.hiVals[base]);
    }
  }
}

// ============================================================================
// 3. STL Formula Arena
// ============================================================================

export class StlEvalResult {
  satisfied: bool;
  sign: i32;
  robustness: f64;
  violationTime: f64;
  hasViolation: bool;

  constructor(satisfied: bool, sign: i32, robustness: f64, violationTime: f64, hasViolation: bool) {
    this.satisfied = satisfied;
    this.sign = sign;
    this.robustness = robustness;
    this.violationTime = violationTime;
    this.hasViolation = hasViolation;
  }
}

export class StlFormula {
  opPtr: i32*;
  cmpPtr: i32*;
  varPtr: i32*;
  threshPtr: f64*;
  tLoPtr: f64*;
  tHiPtr: f64*;
  leftPtr: i32*;
  rightPtr: i32*;
  nodeCount: i32;
  nodeCap: i32;

  constructor() {
    this.nodeCap = 64;
    this.nodeCount = 0;
    unsafe {
      this.opPtr = alloc((this.nodeCap * 4) as usize) as i32*;
      this.cmpPtr = alloc((this.nodeCap * 4) as usize) as i32*;
      this.varPtr = alloc((this.nodeCap * 4) as usize) as i32*;
      this.threshPtr = alloc((this.nodeCap * 8) as usize) as f64*;
      this.tLoPtr = alloc((this.nodeCap * 8) as usize) as f64*;
      this.tHiPtr = alloc((this.nodeCap * 8) as usize) as f64*;
      this.leftPtr = alloc((this.nodeCap * 4) as usize) as i32*;
      this.rightPtr = alloc((this.nodeCap * 4) as usize) as i32*;
    }
  }

  private pushNode(op: i32, cmp: i32, varIdx: i32, thresh: f64, tLo: f64, tHi: f64, left: i32, right: i32): i32 {
    if (this.nodeCount >= this.nodeCap) {
      let nc = this.nodeCap * 2;
      unsafe {
        let nop = alloc((nc * 4) as usize) as i32*;
        let ncmp = alloc((nc * 4) as usize) as i32*;
        let nv = alloc((nc * 4) as usize) as i32*;
        let nth = alloc((nc * 8) as usize) as f64*;
        let ntlo = alloc((nc * 8) as usize) as f64*;
        let nthi = alloc((nc * 8) as usize) as f64*;
        let nl = alloc((nc * 4) as usize) as i32*;
        let nr = alloc((nc * 4) as usize) as i32*;
        let i: i32 = 0;
        while (i < this.nodeCount) {
          nop[i] = this.opPtr[i];
          ncmp[i] = this.cmpPtr[i];
          nv[i] = this.varPtr[i];
          nth[i] = this.threshPtr[i];
          ntlo[i] = this.tLoPtr[i];
          nthi[i] = this.tHiPtr[i];
          nl[i] = this.leftPtr[i];
          nr[i] = this.rightPtr[i];
          i += 1;
        }
        this.opPtr = nop;
        this.cmpPtr = ncmp;
        this.varPtr = nv;
        this.threshPtr = nth;
        this.tLoPtr = ntlo;
        this.tHiPtr = nthi;
        this.leftPtr = nl;
        this.rightPtr = nr;
      }
      this.nodeCap = nc;
    }
    let id = this.nodeCount;
    unsafe {
      this.opPtr[id] = op;
      this.cmpPtr[id] = cmp;
      this.varPtr[id] = varIdx;
      this.threshPtr[id] = thresh;
      this.tLoPtr[id] = tLo;
      this.tHiPtr[id] = tHi;
      this.leftPtr[id] = left;
      this.rightPtr[id] = right;
    }
    this.nodeCount = id + 1;
    return id;
  }

  addPred(varIdx: i32, cmp: i32, threshold: f64): i32 {
    return this.pushNode(STL_OP_PRED, cmp, varIdx, threshold, 0.0, 0.0, -1, -1);
  }

  addNot(child: i32): i32 {
    return this.pushNode(STL_OP_NOT, STL_CMP_LE, 0, 0.0, 0.0, 0.0, child, -1);
  }

  addAnd(left: i32, right: i32): i32 {
    return this.pushNode(STL_OP_AND, STL_CMP_LE, 0, 0.0, 0.0, 0.0, left, right);
  }

  addOr(left: i32, right: i32): i32 {
    return this.pushNode(STL_OP_OR, STL_CMP_LE, 0, 0.0, 0.0, 0.0, left, right);
  }

  addImplies(lhs: i32, rhs: i32): i32 {
    return this.addOr(this.addNot(lhs), rhs);
  }

  addAlways(tLo: f64, tHi: f64, child: i32): i32 {
    return this.pushNode(STL_OP_ALWAYS, STL_CMP_LE, 0, 0.0, tLo, tHi, child, -1);
  }

  addEventually(tLo: f64, tHi: f64, child: i32): i32 {
    return this.pushNode(STL_OP_EVENTUALLY, STL_CMP_LE, 0, 0.0, tLo, tHi, child, -1);
  }

  addUntil(tLo: f64, tHi: f64, left: i32, right: i32): i32 {
    return this.pushNode(STL_OP_UNTIL, STL_CMP_LE, 0, 0.0, tLo, tHi, left, right);
  }
}

// ============================================================================
// 4. Quantitative Robustness Semantics rho(phi, s, t)
// ============================================================================

export function stlRobustnessAt(formula: StlFormula, idx: i32, trace: StlTrace, t: f64): f64 {
  if (idx < 0 || idx >= formula.nodeCount || trace.numSteps <= 0) return 0.0;
  let op: i32 = 0;
  let cmp: i32 = 0;
  let varIdx: i32 = 0;
  let thresh: f64 = 0.0;
  let tLo: f64 = 0.0;
  let tHi: f64 = 0.0;
  let left: i32 = -1;
  let right: i32 = -1;
  unsafe {
    op = formula.opPtr[idx];
    cmp = formula.cmpPtr[idx];
    varIdx = formula.varPtr[idx];
    thresh = formula.threshPtr[idx];
    tLo = formula.tLoPtr[idx];
    tHi = formula.tHiPtr[idx];
    left = formula.leftPtr[idx];
    right = formula.rightPtr[idx];
  }
  if (op == STL_OP_PRED) {
    if (varIdx < 0 || varIdx >= trace.numVars) return f64NegInf();
    let val = trace.sampleAt(varIdx, t);
    return stlPredRobustness(cmp, val, thresh);
  }
  if (op == STL_OP_NOT) {
    return -stlRobustnessAt(formula, left, trace, t);
  }
  if (op == STL_OP_AND) {
    return stlMin(
      stlRobustnessAt(formula, left, trace, t),
      stlRobustnessAt(formula, right, trace, t)
    );
  }
  if (op == STL_OP_OR) {
    return stlMax(
      stlRobustnessAt(formula, left, trace, t),
      stlRobustnessAt(formula, right, trace, t)
    );
  }

  let tEnd: f64 = 0.0;
  unsafe { tEnd = trace.times[trace.numSteps - 1]; }
  let tStart = stlMin(tEnd, t + tLo);
  let tStop = stlMin(tEnd, t + tHi);
  if (op == STL_OP_ALWAYS) {
    if (tStart > tStop) return f64PosInf();
    let infR = stlRobustnessAt(formula, left, trace, tStart);
    let endR = stlRobustnessAt(formula, left, trace, tStop);
    if (endR < infR) infR = endR;
    let i: i32 = 0;
    while (i < trace.numSteps) {
      let tau: f64 = 0.0;
      unsafe { tau = trace.times[i]; }
      if (tau > tStart && tau < tStop) {
        let r = stlRobustnessAt(formula, left, trace, tau);
        if (r < infR) infR = r;
      }
      i += 1;
    }
    return infR;
  }
  if (op == STL_OP_EVENTUALLY) {
    if (tStart > tStop) return f64NegInf();
    let supR = stlRobustnessAt(formula, left, trace, tStart);
    let endR = stlRobustnessAt(formula, left, trace, tStop);
    if (endR > supR) supR = endR;
    let i: i32 = 0;
    while (i < trace.numSteps) {
      let tau: f64 = 0.0;
      unsafe { tau = trace.times[i]; }
      if (tau > tStart && tau < tStop) {
        let r = stlRobustnessAt(formula, left, trace, tau);
        if (r > supR) supR = r;
      }
      i += 1;
    }
    return supR;
  }
  if (op == STL_OP_UNTIL) {
    if (tStart > tStop) return f64NegInf();
    let supU = f64NegInf();
    // Evaluate over endpoints tStart, tStop, and all knots inside [tStart, tStop]
    let k: i32 = -2;
    while (k < trace.numSteps) {
      let t2: f64 = 0.0;
      if (k == -2) t2 = tStart;
      else if (k == -1) t2 = tStop;
      else {
        unsafe { t2 = trace.times[k]; }
        if (t2 <= tStart || t2 >= tStop) {
          k += 1;
          continue;
        }
      }
      let r2 = stlRobustnessAt(formula, right, trace, t2);
      let infL = stlRobustnessAt(formula, left, trace, t);
      let rAtT2 = stlRobustnessAt(formula, left, trace, t2);
      if (rAtT2 < infL) infL = rAtT2;
      let j: i32 = 0;
      while (j < trace.numSteps) {
        let t1: f64 = 0.0;
        unsafe { t1 = trace.times[j]; }
        if (t1 > t && t1 < t2) {
          let rl = stlRobustnessAt(formula, left, trace, t1);
          if (rl < infL) infL = rl;
        }
        j += 1;
      }
      let cand = stlMin(r2, infL);
      if (cand > supU) supU = cand;
      k += 1;
    }
    return supU;
  }
  return 0.0;
}

// Sound interval-valued quantitative monitoring over uncertain signal traces.
export function stlMonitorIntervalAt(formula: StlFormula, idx: i32, trace: StlIntervalTrace, t: f64): Interval {
  if (idx < 0 || idx >= formula.nodeCount || trace.numSteps <= 0) return ivRange(0.0, 0.0);
  let op: i32 = 0;
  let cmp: i32 = 0;
  let varIdx: i32 = 0;
  let thresh: f64 = 0.0;
  let tLo: f64 = 0.0;
  let tHi: f64 = 0.0;
  let left: i32 = -1;
  let right: i32 = -1;
  unsafe {
    op = formula.opPtr[idx];
    cmp = formula.cmpPtr[idx];
    varIdx = formula.varPtr[idx];
    thresh = formula.threshPtr[idx];
    tLo = formula.tLoPtr[idx];
    tHi = formula.tHiPtr[idx];
    left = formula.leftPtr[idx];
    right = formula.rightPtr[idx];
  }
  if (op == STL_OP_PRED) {
    let vIv = trace.sampleIntervalAt(varIdx, t);
    if (cmp == STL_CMP_LE || cmp == STL_CMP_LT) {
      return ivRange(thresh - vIv.hi, thresh - vIv.lo);
    }
    if (cmp == STL_CMP_GE || cmp == STL_CMP_GT) {
      return ivRange(vIv.lo - thresh, vIv.hi - thresh);
    }
    // Equality: -|x - thresh|
    let dMin: f64 = 0.0;
    if (thresh < vIv.lo) dMin = vIv.lo - thresh;
    else if (thresh > vIv.hi) dMin = thresh - vIv.hi;
    let dMax = stlMax(stlAbs(vIv.lo - thresh), stlAbs(vIv.hi - thresh));
    return ivRange(-dMax, -dMin);
  }
  if (op == STL_OP_NOT) {
    let c = stlMonitorIntervalAt(formula, left, trace, t);
    return ivRange(-c.hi, -c.lo);
  }
  if (op == STL_OP_AND) {
    let a = stlMonitorIntervalAt(formula, left, trace, t);
    let b = stlMonitorIntervalAt(formula, right, trace, t);
    return ivRange(stlMin(a.lo, b.lo), stlMin(a.hi, b.hi));
  }
  if (op == STL_OP_OR) {
    let a = stlMonitorIntervalAt(formula, left, trace, t);
    let b = stlMonitorIntervalAt(formula, right, trace, t);
    return ivRange(stlMax(a.lo, b.lo), stlMax(a.hi, b.hi));
  }
  let tEnd: f64 = 0.0;
  unsafe { tEnd = trace.times[trace.numSteps - 1]; }
  let tStart = stlMin(tEnd, t + tLo);
  let tStop = stlMin(tEnd, t + tHi);
  if (op == STL_OP_ALWAYS) {
    if (tStart > tStop) return ivRange(f64PosInf(), f64PosInf());
    let iv = stlMonitorIntervalAt(formula, left, trace, tStart);
    let loR = iv.lo;
    let hiR = iv.hi;
    let eIv = stlMonitorIntervalAt(formula, left, trace, tStop);
    loR = stlMin(loR, eIv.lo);
    hiR = stlMin(hiR, eIv.hi);
    let i: i32 = 0;
    while (i < trace.numSteps) {
      let tau: f64 = 0.0;
      unsafe { tau = trace.times[i]; }
      if (tau > tStart && tau < tStop) {
        let r = stlMonitorIntervalAt(formula, left, trace, tau);
        loR = stlMin(loR, r.lo);
        hiR = stlMin(hiR, r.hi);
      }
      i += 1;
    }
    return ivRange(loR, hiR);
  }
  if (op == STL_OP_EVENTUALLY) {
    if (tStart > tStop) return ivRange(f64NegInf(), f64NegInf());
    let iv = stlMonitorIntervalAt(formula, left, trace, tStart);
    let loR = iv.lo;
    let hiR = iv.hi;
    let eIv = stlMonitorIntervalAt(formula, left, trace, tStop);
    loR = stlMax(loR, eIv.lo);
    hiR = stlMax(hiR, eIv.hi);
    let i: i32 = 0;
    while (i < trace.numSteps) {
      let tau: f64 = 0.0;
      unsafe { tau = trace.times[i]; }
      if (tau > tStart && tau < tStop) {
        let r = stlMonitorIntervalAt(formula, left, trace, tau);
        loR = stlMax(loR, r.lo);
        hiR = stlMax(hiR, r.hi);
      }
      i += 1;
    }
    return ivRange(loR, hiR);
  }
  if (op == STL_OP_UNTIL) {
    if (tStart > tStop) return ivRange(f64NegInf(), f64NegInf());
    let supLo = f64NegInf();
    let supHi = f64NegInf();
    let k: i32 = -2;
    while (k < trace.numSteps) {
      let t2: f64 = 0.0;
      if (k == -2) t2 = tStart;
      else if (k == -1) t2 = tStop;
      else {
        unsafe { t2 = trace.times[k]; }
        if (t2 <= tStart || t2 >= tStop) {
          k += 1;
          continue;
        }
      }
      let r2 = stlMonitorIntervalAt(formula, right, trace, t2);
      let l0 = stlMonitorIntervalAt(formula, left, trace, t);
      let infLo = l0.lo;
      let infHi = l0.hi;
      let l2 = stlMonitorIntervalAt(formula, left, trace, t2);
      infLo = stlMin(infLo, l2.lo);
      infHi = stlMin(infHi, l2.hi);
      let j: i32 = 0;
      while (j < trace.numSteps) {
        let t1: f64 = 0.0;
        unsafe { t1 = trace.times[j]; }
        if (t1 > t && t1 < t2) {
          let rl = stlMonitorIntervalAt(formula, left, trace, t1);
          infLo = stlMin(infLo, rl.lo);
          infHi = stlMin(infHi, rl.hi);
        }
        j += 1;
      }
      supLo = stlMax(supLo, stlMin(r2.lo, infLo));
      supHi = stlMax(supHi, stlMin(r2.hi, infHi));
      k += 1;
    }
    return ivRange(supLo, supHi);
  }
  return ivRange(0.0, 0.0);
}

export function stlMonitor(formula: StlFormula, rootId: i32, trace: StlTrace): StlEvalResult {
  if (trace.numSteps <= 0) {
    return new StlEvalResult(false, STL_VIOLATED, f64NegInf(), 0.0, false);
  }
  let t0: f64 = 0.0;
  unsafe { t0 = trace.times[0]; }
  let rob0 = stlRobustnessAt(formula, rootId, trace, t0);
  let sat = rob0 >= 0.0;
  let violT: f64 = 0.0;
  let hasViol = false;
  if (!sat) {
    let i: i32 = 0;
    while (i < trace.numSteps) {
      let ti: f64 = 0.0;
      unsafe { ti = trace.times[i]; }
      if (stlRobustnessAt(formula, rootId, trace, ti) < 0.0) {
        violT = ti;
        hasViol = true;
        break;
      }
      i += 1;
    }
  }
  return new StlEvalResult(sat, stlClassifyRob(rob0), rob0, violT, hasViol);
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Nonlinear Polynomial Interval / Branch-and-Contract / CAD-style NLSAT Solver.
// Integrates HC4 hull-consistency contractor (`hc4.ms`) and outward-rounded IEEE-754
// intervals (`interval.ms`) with univariate quadratic root/cell decomposition.
// Stage-0 compatible: flat SoA linear-memory arenas, zero generics.
import { alloc } from "@modelscript/std/mem/arena";
import { f64NegInf, f64PosInf, ivIsFinite } from "./interval";
import {
  HC4_EMPTY,
  HC4_EQ,
  HC4_GE,
  HC4_GT,
  HC4_LE,
  HC4_LT,
  Hc4Contractor,
  hc4Sqrt,
} from "./hc4";

export const NLSAT_UNSAT: i32 = 0;
export const NLSAT_SAT: i32 = 1;
export const NLSAT_DELTA_SAT: i32 = 2;
export const NLSAT_UNKNOWN: i32 = 3;

const NLSAT_MAX_VARS: i32 = 32;
const NLSAT_MAX_STACK: i32 = 128;

function nlsatAbsF64(x: f64): f64 {
  if (x < 0.0) return -x;
  return x;
}

function nlsatCheckOpVal(val: f64, op: i32, tol: f64): bool {
  if (val != val) return false;
  if (op == HC4_EQ) return nlsatAbsF64(val) <= tol;
  if (op == HC4_LE) return val <= tol;
  if (op == HC4_LT) return val < 0.0;
  if (op == HC4_GE) return val >= -tol;
  if (op == HC4_GT) return val > 0.0;
  return false;
}

// Univariate quadratic cell decomposition for `a*x^2 + b*x + c <op> 0` on `[lo, hi]`.
// Returns NLSAT_SAT (writing a witness into outRoot[0]) or NLSAT_UNSAT.
export function nlsatCheckPoly2(
  a: f64,
  b: f64,
  c: f64,
  op: i32,
  lo: f64,
  hi: f64,
  outRoot: f64*
): i32 {
  if (lo > hi) return NLSAT_UNSAT;
  let tol = 1.0e-11;
  // Collect critical sample points inside [lo, hi]
  unsafe {
    let pts = alloc((16 * 8) as usize) as f64*;
    let nPts = 0;
    if (ivIsFinite(lo)) { pts[nPts] = lo; nPts += 1; }
    if (ivIsFinite(hi)) { pts[nPts] = hi; nPts += 1; }
    if (nlsatAbsF64(a) < 1.0e-15) {
      if (nlsatAbsF64(b) >= 1.0e-15) {
        let r = -c / b;
        if (r >= lo && r <= hi) { pts[nPts] = r; nPts += 1; }
      }
    } else {
      let disc = b * b - 4.0 * a * c;
      if (disc >= 0.0) {
        let sd = hc4Sqrt(disc);
        let r1 = (-b - sd) / (2.0 * a);
        let r2 = (-b + sd) / (2.0 * a);
        if (r1 >= lo && r1 <= hi) { pts[nPts] = r1; nPts += 1; }
        if (r2 >= lo && r2 <= hi) { pts[nPts] = r2; nPts += 1; }
      }
      let vx = -b / (2.0 * a);
      if (vx >= lo && vx <= hi) { pts[nPts] = vx; nPts += 1; }
    }
    // Sort critical points ascending
    for (let i = 0; i < nPts; i += 1) {
      for (let j = i + 1; j < nPts; j += 1) {
        if (pts[j] < pts[i]) {
          let tmp = pts[i];
          pts[i] = pts[j];
          pts[j] = tmp;
        }
      }
    }
    // Test each 0-cell (critical point) and 1-cell (open interval sample)
    let samples = alloc((32 * 8) as usize) as f64*;
    let nS = 0;
    if (nPts == 0) {
      samples[nS] = 0.0; nS += 1;
    } else {
      if (!ivIsFinite(lo)) { samples[nS] = pts[0] - 1.0; nS += 1; }
      for (let i = 0; i < nPts; i += 1) {
        samples[nS] = pts[i]; nS += 1;
        if (i + 1 < nPts && pts[i + 1] > pts[i]) {
          samples[nS] = 0.5 * (pts[i] + pts[i + 1]);
          nS += 1;
        }
      }
      if (!ivIsFinite(hi)) { samples[nS] = pts[nPts - 1] + 1.0; nS += 1; }
    }
    for (let i = 0; i < nS; i += 1) {
      let x = samples[i];
      if (x < lo || x > hi) continue;
      let val = (a * x + b) * x + c;
      if (nlsatCheckOpVal(val, op, tol)) {
        outRoot[0] = x;
        return NLSAT_SAT;
      }
    }
  }
  return NLSAT_UNSAT;
}

export class NlsatContext {
  hc4: Hc4Contractor;
  model: f64*;
  outLo: f64*;
  outHi: f64*;
  splitsUsed: i32;
  hc4Prunes: i32;

  constructor() {
    this.hc4 = new Hc4Contractor();
    this.splitsUsed = 0;
    this.hc4Prunes = 0;
    unsafe {
      this.model = alloc((NLSAT_MAX_VARS as usize) * 8) as f64*;
      this.outLo = alloc((NLSAT_MAX_VARS as usize) * 8) as f64*;
      this.outHi = alloc((NLSAT_MAX_VARS as usize) * 8) as f64*;
      for (let v = 0; v < NLSAT_MAX_VARS; v += 1) {
        this.model[v] = 0.0;
        this.outLo[v] = f64NegInf();
        this.outHi[v] = f64PosInf();
      }
    }
  }

  reset(): void {
    this.hc4.reset();
    this.splitsUsed = 0;
    this.hc4Prunes = 0;
  }

  addVar(lo: f64, hi: f64): i32 {
    let v = this.hc4.addVar(lo, hi);
    if (v >= 0) {
      unsafe {
        this.outLo[v] = lo;
        this.outHi[v] = hi;
        if (ivIsFinite(lo) && ivIsFinite(hi)) this.model[v] = 0.5 * (lo + hi);
        else if (ivIsFinite(lo)) this.model[v] = lo + 1.0;
        else if (ivIsFinite(hi)) this.model[v] = hi - 1.0;
        else this.model[v] = 0.0;
      }
    }
    return v;
  }

  setVarBounds(v: i32, lo: f64, hi: f64): void {
    this.hc4.setVarBounds(v, lo, hi);
  }

  varNode(v: i32): i32 { return this.hc4.varNode(v); }
  constNode(c: f64): i32 { return this.hc4.constNode(c); }
  negNode(a: i32): i32 { return this.hc4.negNode(a); }
  addNode(a: i32, b: i32): i32 { return this.hc4.addNode(a, b); }
  subNode(a: i32, b: i32): i32 { return this.hc4.subNode(a, b); }
  mulNode(a: i32, b: i32): i32 { return this.hc4.mulNode(a, b); }
  divNode(a: i32, b: i32): i32 { return this.hc4.divNode(a, b); }
  sqrNode(a: i32): i32 { return this.hc4.sqrNode(a); }
  powIntNode(a: i32, exp: i32): i32 { return this.hc4.powIntNode(a, exp); }
  addConstraint(root: i32, op: i32): i32 { return this.hc4.addConstraint(root, op); }

  getLo(v: i32): f64 {
    if (v < 0 || v >= this.hc4.varCount) return f64NegInf();
    unsafe { return this.outLo[v]; }
  }

  getHi(v: i32): f64 {
    if (v < 0 || v >= this.hc4.varCount) return f64PosInf();
    unsafe { return this.outHi[v]; }
  }

  getModel(v: i32): f64 {
    if (v < 0 || v >= this.hc4.varCount) return 0.0;
    unsafe { return this.model[v]; }
  }

  private saveResultFromHc4(pt: f64*): void {
    unsafe {
      for (let v = 0; v < this.hc4.varCount; v += 1) {
        this.outLo[v] = this.hc4.varLo[v];
        this.outHi[v] = this.hc4.varHi[v];
        this.model[v] = pt[v];
      }
    }
  }

  private computeMidpoint(outPt: f64*): void {
    unsafe {
      for (let v = 0; v < this.hc4.varCount; v += 1) {
        let lo = this.hc4.varLo[v];
        let hi = this.hc4.varHi[v];
        if (ivIsFinite(lo) && ivIsFinite(hi)) outPt[v] = 0.5 * (lo + hi);
        else if (ivIsFinite(lo)) outPt[v] = lo + 1.0;
        else if (ivIsFinite(hi)) outPt[v] = hi - 1.0;
        else outPt[v] = 0.0;
      }
    }
  }

  // Solve nonlinear system using HC4 hull-consistency contraction + branch-and-contract.
  // Soundness invariant: NEVER returns NLSAT_UNSAT unless every branch covering the
  // entire initial box is pruned to empty by HC4 (interval refutation).
  solve(maxSplits: i32, epsIn: f64): i32 {
    let nv = this.hc4.varCount;
    let eps = epsIn if epsIn > 0.0 else 1.0e-9;
    let splitLim = maxSplits if maxSplits > 0 else 64;
    this.splitsUsed = 0;
    this.hc4Prunes = 0;

    // 1. Initial HC4 contraction on the full box (proves x*x + y*y < 0 UNSAT immediately,
    //    narrows x*x == 4 && x > 0 to [2, 2]).
    let initSt = this.hc4.contract(32, eps);
    if (initSt == HC4_EMPTY) {
      this.hc4Prunes = 1;
      return NLSAT_UNSAT;
    }

    unsafe {
      let pt = alloc(((nv if nv > 0 else 1) as usize) * 8) as f64*;
      let initLo = alloc(((nv if nv > 0 else 1) as usize) * 8) as f64*;
      let initHi = alloc(((nv if nv > 0 else 1) as usize) * 8) as f64*;
      this.hc4.snapshotVars(initLo, initHi);
      for (let v = 0; v < nv; v += 1) {
        this.outLo[v] = initLo[v];
        this.outHi[v] = initHi[v];
      }

      if (nv == 0) {
        if (this.hc4.pointSatisfies(pt, eps)) return NLSAT_SAT;
        return NLSAT_UNSAT;
      }

      // 2. Check midpoint of initial contracted box
      this.computeMidpoint(pt);
      if (this.hc4.pointSatisfies(pt, eps)) {
        this.saveResultFromHc4(pt);
        return NLSAT_SAT;
      }

      // 3. Branch-and-contract DFS stack over full domain (every split partitions a box into two
      //    exhaustive halves [lo, mid] U [mid, hi], preserving soundness of UNSAT).
      let stride = nv;
      let stackLo = alloc(((NLSAT_MAX_STACK * stride) as usize) * 8) as f64*;
      let stackHi = alloc(((NLSAT_MAX_STACK * stride) as usize) * 8) as f64*;
      let sp = 1;
      for (let v = 0; v < nv; v += 1) {
        stackLo[v] = initLo[v];
        stackHi[v] = initHi[v];
      }

      let hitLimit = false;
      let deltaSatFound = false;
      let deltaLo = alloc((stride as usize) * 8) as f64*;
      let deltaHi = alloc((stride as usize) * 8) as f64*;
      let deltaPt = alloc((stride as usize) * 8) as f64*;

      while (sp > 0) {
        sp -= 1;
        let off = sp * stride;
        for (let v = 0; v < nv; v += 1) {
          this.hc4.varLo[v] = stackLo[off + v];
          this.hc4.varHi[v] = stackHi[off + v];
        }
        let st = this.hc4.contract(16, eps);
        if (st == HC4_EMPTY) {
          this.hc4Prunes = this.hc4Prunes + 1;
          continue;
        }
        this.computeMidpoint(pt);
        if (this.hc4.pointSatisfies(pt, eps)) {
          this.saveResultFromHc4(pt);
          return NLSAT_SAT;
        }

        // Pick widest variable to split
        let bestV = -1;
        let bestW = -1.0;
        let anyInf = false;
        for (let v = 0; v < nv; v += 1) {
          let lo = this.hc4.varLo[v];
          let hi = this.hc4.varHi[v];
          if (!ivIsFinite(lo) || !ivIsFinite(hi)) {
            if (!anyInf) { bestV = v; anyInf = true; }
          } else if (!anyInf) {
            let w = hi - lo;
            if (w > bestW) { bestW = w; bestV = v; }
          }
        }
        if (bestV < 0 || (!anyInf && bestW <= eps)) {
          if (!deltaSatFound) {
            deltaSatFound = true;
            for (let v = 0; v < nv; v += 1) {
              deltaLo[v] = this.hc4.varLo[v];
              deltaHi[v] = this.hc4.varHi[v];
              deltaPt[v] = pt[v];
            }
          }
          continue;
        }
        if (this.splitsUsed >= splitLim || sp + 2 > NLSAT_MAX_STACK) {
          hitLimit = true;
          continue;
        }
        this.splitsUsed = this.splitsUsed + 1;

        let lo = this.hc4.varLo[bestV];
        let hi = this.hc4.varHi[bestV];
        let mid = 0.0;
        if (ivIsFinite(lo) && ivIsFinite(hi)) mid = 0.5 * (lo + hi);
        else if (ivIsFinite(lo)) mid = lo + 1.0;
        else if (ivIsFinite(hi)) mid = hi - 1.0;
        else mid = 0.0;

        // Guard against floating-point non-progress
        if (mid <= lo || mid >= hi) {
          if (!deltaSatFound) {
            deltaSatFound = true;
            for (let v = 0; v < nv; v += 1) {
              deltaLo[v] = this.hc4.varLo[v];
              deltaHi[v] = this.hc4.varHi[v];
              deltaPt[v] = pt[v];
            }
          }
          continue;
        }

        // Push right half [mid, hi]
        let offR = sp * stride;
        for (let v = 0; v < nv; v += 1) {
          stackLo[offR + v] = this.hc4.varLo[v];
          stackHi[offR + v] = this.hc4.varHi[v];
        }
        stackLo[offR + bestV] = mid;
        sp += 1;

        // Push left half [lo, mid]
        let offL = sp * stride;
        for (let v = 0; v < nv; v += 1) {
          stackLo[offL + v] = this.hc4.varLo[v];
          stackHi[offL + v] = this.hc4.varHi[v];
        }
        stackHi[offL + bestV] = mid;
        sp += 1;
      }

      if (deltaSatFound) {
        for (let v = 0; v < nv; v += 1) {
          this.outLo[v] = deltaLo[v];
          this.outHi[v] = deltaHi[v];
          this.model[v] = deltaPt[v];
        }
        return NLSAT_DELTA_SAT;
      }
      if (hitLimit) {
        // Restore initial contracted bounds
        for (let v = 0; v < nv; v += 1) {
          this.outLo[v] = initLo[v];
          this.outHi[v] = initHi[v];
        }
        return NLSAT_UNKNOWN;
      }
      return NLSAT_UNSAT;
    }
  }
}

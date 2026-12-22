// SPDX-License-Identifier: AGPL-3.0-or-later
// Farkas-based Linear Arithmetic Craig Interpolant Synthesizer & Self-Checking Validator.
//
// Given mutually inconsistent linear constraints A and B (A /\ B |= false), where each
// constraint is `sum_{v < numVars} c_v * x_v <= rhs` (or `< rhs` when `isStrict` is true),
// solves the Farkas Dual Two-Phase Simplex LP:
//   lambda_A >= 0, lambda_B >= 0
//   sum_i lambda_i * C_{i, v} = 0     for all variables v
//   sum_i lambda_i = 1                (unit-simplex normalization)
//   minimize sum_i lambda_i * d_i
//
// When optimal Z* < 0 (or Z* == 0 with positive weight on at least one strict inequality),
// extracts the Craig interpolant:
//   I(x) := (lambda_A^T C_A) x <= lambda_A^T d_A   (strict `<` if an active A constraint is strict)
// satisfying:
//   1. A |= I
//   2. I /\ B |= false
//   3. vars(I) subseteq vars(A) cap vars(B)
//
// Zero generics; strict `unsafe`; Stage-0 compatible; SoA linear-memory layout.
import { alloc } from "@modelscript/std/mem/arena";
import { LRA_MAX_ROWS, LRA_MAX_USER_VARS, LRA_OP_EQ, LRA_OP_GT, LRA_OP_LE, LRA_OP_LT, LRA_UNSAT, LraTableau } from "./lra";

export const CRAIG_FOUND: i32 = 0;
export const CRAIG_CONSISTENT: i32 = 1;
export const CRAIG_ERROR: i32 = 2;

const CRAIG_EPS: f64 = 1.0e-9;
const CRAIG_ZERO_TOL: f64 = 1.0e-7;
const CRAIG_STRICT_TIE: f64 = 1.0e-6;
const CRAIG_MAX_PIVOTS: i32 = 512;

function ciAbs(x: f64): f64 {
  if (x < 0.0) return -x;
  return x;
}

function ciMax(a: f64, b: f64): f64 {
  if (a > b) return a;
  return b;
}

function ciIsNearInt(x: f64): bool {
  let r: i32 = (x + 0.5) as i32 if x >= 0.0 else (x - 0.5) as i32;
  return ciAbs(x - (r as f64)) < 1.0e-7;
}

function ciRoundI32(x: f64): i32 {
  if (x >= 0.0) return (x + 0.5) as i32;
  return (x - 0.5) as i32;
}

// Single linear inequality: sum_{v < numVars} coeffs[v] * x_v <= rhs (or `< rhs` if `isStrict`).
export class LinConstraint {
  numVars: i32;
  coeffs: f64*;
  rhs: f64;
  isStrict: bool;

  constructor(numVars: i32, coeffs: f64*, rhs: f64, isStrict: bool) {
    this.numVars = numVars;
    this.coeffs = coeffs;
    this.rhs = rhs;
    this.isStrict = isStrict;
  }
}

export function linConstrZero(numVars: i32, rhs: f64, isStrict: bool): LinConstraint {
  let nv = numVars if numVars > 0 else 1;
  unsafe {
    let cs = alloc((nv * 8) as usize) as f64*;
    let i: i32 = 0;
    while (i < nv) {
      cs[i] = 0.0;
      i += 1;
    }
    return new LinConstraint(nv, cs, rhs, isStrict);
  }
}

export function linConstrBound(numVars: i32, varIdx: i32, coeff: f64, rhs: f64, isStrict: bool): LinConstraint {
  let c = linConstrZero(numVars, rhs, isStrict);
  if (varIdx >= 0 && varIdx < c.numVars) {
    unsafe { c.coeffs[varIdx] = coeff; }
  }
  return c;
}

export function linConstrDiff(
  numVars: i32,
  vA: i32,
  vB: i32,
  cA: f64,
  cB: f64,
  rhs: f64,
  isStrict: bool
): LinConstraint {
  let c = linConstrZero(numVars, rhs, isStrict);
  unsafe {
    if (vA >= 0 && vA < c.numVars) c.coeffs[vA] = c.coeffs[vA] + cA;
    if (vB >= 0 && vB < c.numVars) c.coeffs[vB] = c.coeffs[vB] + cB;
  }
  return c;
}

export function linConstrCopy(src: LinConstraint): LinConstraint {
  let nv = src.numVars if src.numVars > 0 else 1;
  unsafe {
    let cs = alloc((nv * 8) as usize) as f64*;
    let i: i32 = 0;
    while (i < nv) {
      cs[i] = src.coeffs[i];
      i += 1;
    }
    return new LinConstraint(nv, cs, src.rhs, src.isStrict);
  }
}

// Exact real negation:
//   not (c^T x <= rhs)  <=>  (-c)^T x < -rhs
//   not (c^T x <  rhs)  <=>  (-c)^T x <= -rhs
export function linConstrNegate(src: LinConstraint): LinConstraint {
  let nv = src.numVars if src.numVars > 0 else 1;
  unsafe {
    let cs = alloc((nv * 8) as usize) as f64*;
    let i: i32 = 0;
    while (i < nv) {
      let v = src.coeffs[i];
      cs[i] = 0.0 if v == 0.0 else -v;
      i += 1;
    }
    return new LinConstraint(nv, cs, -src.rhs, !src.isStrict);
  }
}

// Exact integer negation when all coefficients and rhs are integers:
//   not (c^T x <= rhs)  <=>  c^T x >= rhs + 1  <=>  (-c)^T x <= -rhs - 1
//   not (c^T x <  rhs)  <=>  c^T x >= rhs      <=>  (-c)^T x <= -rhs
export function linConstrNegateInt(src: LinConstraint): LinConstraint {
  let allInt = ciIsNearInt(src.rhs);
  let i: i32 = 0;
  unsafe {
    while (allInt && i < src.numVars) {
      if (!ciIsNearInt(src.coeffs[i])) allInt = false;
      i += 1;
    }
    if (!allInt) return linConstrNegate(src);
    let nv = src.numVars if src.numVars > 0 else 1;
    let cs = alloc((nv * 8) as usize) as f64*;
    i = 0;
    while (i < nv) {
      let v = src.coeffs[i];
      cs[i] = 0.0 if v == 0.0 else -v;
      i += 1;
    }
    let nr = -src.rhs if src.isStrict else (-src.rhs - 1.0);
    return new LinConstraint(nv, cs, nr, false);
  }
}

export function linConstrAllZeroCoeffs(c: LinConstraint, tol: f64): bool {
  let i: i32 = 0;
  unsafe {
    while (i < c.numVars) {
      if (ciAbs(c.coeffs[i]) > tol) return false;
      i += 1;
    }
  }
  return true;
}

export function linConstrIsTrue(c: LinConstraint, tol: f64): bool {
  if (!linConstrAllZeroCoeffs(c, tol)) return false;
  if (c.isStrict) return c.rhs > tol;
  return c.rhs >= -tol;
}

export function linConstrIsFalse(c: LinConstraint, tol: f64): bool {
  if (!linConstrAllZeroCoeffs(c, tol)) return false;
  if (c.isStrict) return c.rhs <= tol;
  return c.rhs < -tol;
}

export function linConstrEquals(a: LinConstraint, b: LinConstraint, tol: f64): bool {
  if (a.numVars != b.numVars || a.isStrict != b.isStrict) return false;
  if (ciAbs(a.rhs - b.rhs) > tol) return false;
  let i: i32 = 0;
  unsafe {
    while (i < a.numVars) {
      if (ciAbs(a.coeffs[i] - b.coeffs[i]) > tol) return false;
      i += 1;
    }
  }
  return true;
}

export function linConstrEval(c: LinConstraint, vals: f64*, valLen: i32): f64 {
  let sum: f64 = 0.0;
  let lim = c.numVars if c.numVars < valLen else valLen;
  let i: i32 = 0;
  unsafe {
    while (i < lim) {
      sum += c.coeffs[i] * vals[i];
      i += 1;
    }
  }
  return sum;
}

export function linConstrSatisfiedBy(c: LinConstraint, vals: f64*, valLen: i32, tol: f64): bool {
  let lhs = linConstrEval(c, vals, valLen);
  if (c.isStrict) return lhs < c.rhs - tol;
  return lhs <= c.rhs + tol;
}

export function linConstrUsesOnlyMask(c: LinConstraint, mask: u8*, maskLen: i32, tol: f64): bool {
  let i: i32 = 0;
  unsafe {
    while (i < c.numVars) {
      if (ciAbs(c.coeffs[i]) > tol) {
        if (i >= maskLen || mask[i] == (0 as u8)) return false;
      }
      i += 1;
    }
  }
  return true;
}

export function linConstrNormalize(c: LinConstraint): LinConstraint {
  let maxAbs: f64 = 0.0;
  let i: i32 = 0;
  unsafe {
    while (i < c.numVars) {
      let a = ciAbs(c.coeffs[i]);
      if (a > maxAbs) maxAbs = a;
      i += 1;
    }
    if (maxAbs <= CRAIG_ZERO_TOL) {
      if (c.rhs < -CRAIG_ZERO_TOL || (c.isStrict && c.rhs <= CRAIG_ZERO_TOL)) {
        return linConstrZero(c.numVars, -1.0, false);
      }
      return linConstrZero(c.numVars, 0.0, false);
    }
    let cs = alloc((c.numVars * 8) as usize) as f64*;
    i = 0;
    while (i < c.numVars) {
      let v = c.coeffs[i];
      if (ciAbs(v) <= CRAIG_ZERO_TOL) cs[i] = 0.0;
      else cs[i] = v / maxAbs;
      i += 1;
    }
    let nr = c.rhs / maxAbs;
    if (ciAbs(nr) <= CRAIG_ZERO_TOL) nr = 0.0;
    return new LinConstraint(c.numVars, cs, nr, c.isStrict);
  }
}

export function linConstrAssertIntoTableau(tab: LraTableau, c: LinConstraint): bool {
  let op = LRA_OP_LT if c.isStrict else LRA_OP_LE;
  let nv = c.numVars if c.numVars <= LRA_MAX_USER_VARS else LRA_MAX_USER_VARS;
  return tab.addConstraint(c.coeffs, nv, op, c.rhs);
}

export function linConstrAssertRemapped(
  tab: LraTableau,
  c: LinConstraint,
  varMap: i32*,
  mapLen: i32,
  totalVars: i32
): bool {
  let n = totalVars if totalVars <= LRA_MAX_USER_VARS else LRA_MAX_USER_VARS;
  unsafe {
    let mapped = alloc((n * 8) as usize) as f64*;
    let i: i32 = 0;
    while (i < n) {
      mapped[i] = 0.0;
      i += 1;
    }
    i = 0;
    while (i < c.numVars && i < mapLen) {
      let cv = c.coeffs[i];
      if (ciAbs(cv) > 1.0e-12) {
        let dst = varMap[i];
        if (dst >= 0 && dst < n) {
          mapped[dst] = mapped[dst] + cv;
        }
      }
      i += 1;
    }
    let op = LRA_OP_LT if c.isStrict else LRA_OP_LE;
    return tab.addConstraint(mapped, n, op, c.rhs);
  }
}

// Flat SoA list of linear constraints over a shared variable space `0..numVars-1`.
export class LinConstraintSet {
  numVars: i32;
  count: i32;
  cap: i32;
  coeffs: f64*;
  rhs: f64*;
  isStrict: u8*;

  constructor(numVars: i32, initCap: i32) {
    let nv = numVars if numVars > 0 else 1;
    let c = initCap if initCap > 0 else 8;
    this.numVars = nv;
    this.count = 0;
    this.cap = c;
    unsafe {
      this.coeffs = alloc((c * nv * 8) as usize) as f64*;
      this.rhs = alloc((c * 8) as usize) as f64*;
      this.isStrict = alloc(c as usize) as u8*;
    }
  }

  private grow(): void {
    let nc = this.cap * 2;
    let nv = this.numVars;
    unsafe {
      let nCoeffs = alloc((nc * nv * 8) as usize) as f64*;
      let nRhs = alloc((nc * 8) as usize) as f64*;
      let nStrict = alloc(nc as usize) as u8*;
      let total = this.count * nv;
      let i: i32 = 0;
      while (i < total) {
        nCoeffs[i] = this.coeffs[i];
        i += 1;
      }
      i = 0;
      while (i < this.count) {
        nRhs[i] = this.rhs[i];
        nStrict[i] = this.isStrict[i];
        i += 1;
      }
      this.coeffs = nCoeffs;
      this.rhs = nRhs;
      this.isStrict = nStrict;
      this.cap = nc;
    }
  }

  clear(): void {
    this.count = 0;
  }

  addConstraint(c: LinConstraint): i32 {
    if (this.count >= this.cap) this.grow();
    let idx = this.count;
    let nv = this.numVars;
    let off = idx * nv;
    let lim = c.numVars if c.numVars < nv else nv;
    unsafe {
      let j: i32 = 0;
      while (j < lim) {
        this.coeffs[off + j] = c.coeffs[j];
        j += 1;
      }
      while (j < nv) {
        this.coeffs[off + j] = 0.0;
        j += 1;
      }
      this.rhs[idx] = c.rhs;
      this.isStrict[idx] = (1 as u8) if c.isStrict else (0 as u8);
    }
    this.count = idx + 1;
    return idx;
  }

  addBound(varIdx: i32, coeff: f64, rhs: f64, isStrict: bool): i32 {
    return this.addConstraint(linConstrBound(this.numVars, varIdx, coeff, rhs, isStrict));
  }

  addLe(varIdx: i32, rhs: f64): i32 {
    return this.addBound(varIdx, 1.0, rhs, false);
  }

  addLt(varIdx: i32, rhs: f64): i32 {
    return this.addBound(varIdx, 1.0, rhs, true);
  }

  addGe(varIdx: i32, rhs: f64): i32 {
    return this.addBound(varIdx, -1.0, -rhs, false);
  }

  addGt(varIdx: i32, rhs: f64): i32 {
    return this.addBound(varIdx, -1.0, -rhs, true);
  }

  addEq(varIdx: i32, rhs: f64): void {
    this.addLe(varIdx, rhs);
    this.addGe(varIdx, rhs);
  }

  addDiffLe(vA: i32, vB: i32, rhs: f64): i32 {
    return this.addConstraint(linConstrDiff(this.numVars, vA, vB, 1.0, -1.0, rhs, false));
  }

  addDiffEq(vA: i32, vB: i32, rhs: f64): void {
    this.addDiffLe(vA, vB, rhs);
    this.addConstraint(linConstrDiff(this.numVars, vA, vB, -1.0, 1.0, -rhs, false));
  }

  get(idx: i32): LinConstraint {
    let nv = this.numVars;
    unsafe {
      let cs = alloc((nv * 8) as usize) as f64*;
      let off = idx * nv;
      let j: i32 = 0;
      while (j < nv) {
        cs[j] = this.coeffs[off + j];
        j += 1;
      }
      return new LinConstraint(nv, cs, this.rhs[idx], this.isStrict[idx] != (0 as u8));
    }
  }

  addRemappedFrom(src: LinConstraintSet, srcIdx: i32, varMap: i32*, mapLen: i32): i32 {
    if (this.count >= this.cap) this.grow();
    let idx = this.count;
    let nv = this.numVars;
    let dstOff = idx * nv;
    let srcOff = srcIdx * src.numVars;
    unsafe {
      let j: i32 = 0;
      while (j < nv) {
        this.coeffs[dstOff + j] = 0.0;
        j += 1;
      }
      j = 0;
      while (j < src.numVars && j < mapLen) {
        let cv = src.coeffs[srcOff + j];
        if (ciAbs(cv) > 1.0e-12) {
          let dv = varMap[j];
          if (dv >= 0 && dv < nv) {
            this.coeffs[dstOff + dv] = this.coeffs[dstOff + dv] + cv;
          }
        }
        j += 1;
      }
      this.rhs[idx] = src.rhs[srcIdx];
      this.isStrict[idx] = src.isStrict[srcIdx];
    }
    this.count = idx + 1;
    return idx;
  }

  assertAllIntoTableau(tab: LraTableau): bool {
    let nv = this.numVars if this.numVars <= LRA_MAX_USER_VARS else LRA_MAX_USER_VARS;
    let i: i32 = 0;
    unsafe {
      while (i < this.count) {
        let rowPtr = (this.coeffs as usize + ((i * this.numVars * 8) as usize)) as f64*;
        let op = LRA_OP_LT if this.isStrict[i] != (0 as u8) else LRA_OP_LE;
        if (!tab.addConstraint(rowPtr, nv, op, this.rhs[i])) return false;
        i += 1;
      }
    }
    return true;
  }

  contains(c: LinConstraint, tol: f64): bool {
    let i: i32 = 0;
    while (i < this.count) {
      if (linConstrEquals(this.get(i), c, tol)) return true;
      i += 1;
    }
    return false;
  }
}

export class CraigInterpResult {
  status: i32;
  interpolant: LinConstraint?;
  lambdaA: f64*;
  lambdaB: f64*;
  countA: i32;
  countB: i32;
  sharedMask: u8*;
  numVars: i32;
  dualValue: f64;
  verified: bool;

  constructor(status: i32, numVars: i32, countA: i32, countB: i32) {
    this.status = status;
    this.interpolant = null;
    this.countA = countA;
    this.countB = countB;
    this.numVars = numVars;
    this.dualValue = 0.0;
    this.verified = false;
    unsafe {
      this.lambdaA = alloc(((countA if countA > 0 else 1) * 8) as usize) as f64*;
      this.lambdaB = alloc(((countB if countB > 0 else 1) * 8) as usize) as f64*;
      this.sharedMask = alloc((numVars if numVars > 0 else 1) as usize) as u8*;
      let i: i32 = 0;
      while (i < countA) { this.lambdaA[i] = 0.0; i += 1; }
      i = 0;
      while (i < countB) { this.lambdaB[i] = 0.0; i += 1; }
      i = 0;
      while (i < numVars) { this.sharedMask[i] = 0 as u8; i += 1; }
    }
  }
}

// Compute mask[v] = 1 iff variable `v` appears with non-zero coefficient in both A and B.
export function computeCraigSharedMask(
  numVars: i32,
  setA: LinConstraintSet,
  setB: LinConstraintSet,
  tol: f64
): u8* {
  let nv = numVars if numVars > 0 else 1;
  unsafe {
    let inA = alloc(nv as usize) as u8*;
    let inB = alloc(nv as usize) as u8*;
    let shared = alloc(nv as usize) as u8*;
    let v: i32 = 0;
    while (v < nv) {
      inA[v] = 0 as u8;
      inB[v] = 0 as u8;
      shared[v] = 0 as u8;
      v += 1;
    }
    let i: i32 = 0;
    while (i < setA.count) {
      let off = i * setA.numVars;
      let lim = setA.numVars if setA.numVars < nv else nv;
      v = 0;
      while (v < lim) {
        if (ciAbs(setA.coeffs[off + v]) > tol) inA[v] = 1 as u8;
        v += 1;
      }
      i += 1;
    }
    i = 0;
    while (i < setB.count) {
      let off = i * setB.numVars;
      let lim = setB.numVars if setB.numVars < nv else nv;
      v = 0;
      while (v < lim) {
        if (ciAbs(setB.coeffs[off + v]) > tol) inB[v] = 1 as u8;
        v += 1;
      }
      i += 1;
    }
    v = 0;
    while (v < nv) {
      if (inA[v] != (0 as u8) && inB[v] != (0 as u8)) shared[v] = 1 as u8;
      v += 1;
    }
    return shared;
  }
}

// Check if `setA /\ setB` is UNSAT via LraTableau (only when within tableau bounds).
function checkSetsUnsatSemantic(setA: LinConstraintSet, setB: LinConstraintSet, extra: LinConstraint?): i32 {
  let maxVars = setA.numVars if setA.numVars > setB.numVars else setB.numVars;
  let totalRows = setA.count + setB.count + (1 if extra != null else 0);
  if (maxVars > LRA_MAX_USER_VARS || totalRows >= LRA_MAX_ROWS) {
    return -1; // Indeterminate (exceeds LraTableau capacity)
  }
  let tab = new LraTableau();
  if (!setA.assertAllIntoTableau(tab)) return 1;
  if (!setB.assertAllIntoTableau(tab)) return 1;
  if (extra != null) {
    if (!linConstrAssertIntoTableau(tab, extra)) return 1;
  }
  let st = tab.check(256);
  if (st == LRA_UNSAT) return 1;
  if (st == 1) return 0; // LRA_SAT
  return -1;
}

// Semantic self-check of Craig interpolant `interp` for `(setA, setB)` using `LraTableau`:
//   1. vars(interp) subseteq vars(setA) cap vars(setB)
//   2. setA /\ !interp is UNSAT  (A => interp)
//   3. interp /\ setB is UNSAT   (interp /\ B => false)
export function verifyCraigInterpolantSemantic(
  numVars: i32,
  setA: LinConstraintSet,
  setB: LinConstraintSet,
  interp: LinConstraint,
  tol: f64
): bool {
  let shared = computeCraigSharedMask(numVars, setA, setB, tol);
  if (!linConstrUsesOnlyMask(interp, shared, numVars, tol)) return false;

  let emptySet = new LinConstraintSet(numVars, 1);

  // Check A /\ !interp == UNSAT
  let negI = linConstrNegate(interp);
  let r1 = checkSetsUnsatSemantic(setA, emptySet, negI);
  if (r1 != 1) return false;

  // Check interp /\ B == UNSAT
  let r2 = checkSetsUnsatSemantic(emptySet, setB, interp);
  if (r2 != 1) return false;

  return true;
}

// Independent Farkas + semantic validator for a Craig interpolant `interp` with dual weights.
// Verifies:
//   1. Nonnegativity: lambdaA[i] >= -tol, lambdaB[j] >= -tol, sum(lambdaA) + sum(lambdaB) > tol.
//   2. Shared-variable restriction: every nonzero variable in `interp` appears in both A and B.
//   3. Entailment certificate: lambdaA^T C_A = interp.coeffs and lambdaA^T d_A <= interp.rhs (up to scale).
//   4. Refutation certificate: interp.coeffs + lambdaB^T C_B = 0 and interp.rhs + lambdaB^T d_B < 0
//      (or == 0 when at least one active inequality in interp or B is strict).
//   5. Also cross-checks semantically with `LraTableau` when problem fits in tableau capacity.
export function verifyCraigInterpolant(
  numVars: i32,
  setA: LinConstraintSet,
  setB: LinConstraintSet,
  interp: LinConstraint,
  lambdaA: f64*,
  lambdaB: f64*,
  tol: f64
): bool {
  let eps = tol if tol > 0.0 else 1.0e-6;
  let shared = computeCraigSharedMask(numVars, setA, setB, eps);
  if (!linConstrUsesOnlyMask(interp, shared, numVars, eps)) return false;

  let sumWA: f64 = 0.0;
  let sumWB: f64 = 0.0;
  let anyStrictA = false;
  let anyStrictB = false;

  unsafe {
    let i: i32 = 0;
    while (i < setA.count) {
      let w = lambdaA[i];
      if (w < -eps) return false;
      if (w > eps) {
        sumWA += w;
        if (setA.isStrict[i] != (0 as u8)) anyStrictA = true;
      }
      i += 1;
    }
    i = 0;
    while (i < setB.count) {
      let w = lambdaB[i];
      if (w < -eps) return false;
      if (w > eps) {
        sumWB += w;
        if (setB.isStrict[i] != (0 as u8)) anyStrictB = true;
      }
      i += 1;
    }
    if (sumWA + sumWB <= eps) return false;

    // Infer positive scale factor s > 0 such that lambdaA^T C_A = s * interp.coeffs.
    // (Normalization divides the raw Farkas hyperplane by maxCoeff.)
    let aCoeffs = alloc((numVars * 8) as usize) as f64*;
    let bCoeffs = alloc((numVars * 8) as usize) as f64*;
    let v: i32 = 0;
    while (v < numVars) {
      aCoeffs[v] = 0.0;
      bCoeffs[v] = 0.0;
      v += 1;
    }
    let aRhs: f64 = 0.0;
    let bRhs: f64 = 0.0;

    i = 0;
    while (i < setA.count) {
      let w = lambdaA[i];
      if (w > eps) {
        let off = i * setA.numVars;
        let lim = setA.numVars if setA.numVars < numVars else numVars;
        v = 0;
        while (v < lim) {
          aCoeffs[v] = aCoeffs[v] + w * setA.coeffs[off + v];
          v += 1;
        }
        aRhs += w * setA.rhs[i];
      }
      i += 1;
    }
    i = 0;
    while (i < setB.count) {
      let w = lambdaB[i];
      if (w > eps) {
        let off = i * setB.numVars;
        let lim = setB.numVars if setB.numVars < numVars else numVars;
        v = 0;
        while (v < lim) {
          bCoeffs[v] = bCoeffs[v] + w * setB.coeffs[off + v];
          v += 1;
        }
        bRhs += w * setB.rhs[i];
      }
      i += 1;
    }

    // Check variable balance: aCoeffs + bCoeffs == 0
    v = 0;
    while (v < numVars) {
      if (ciAbs(aCoeffs[v] + bCoeffs[v]) > eps) return false;
      v += 1;
    }

    // Check strict global contradiction: aRhs + bRhs < 0 (or == 0 with strict active).
    let zTotal = aRhs + bRhs;
    let globalStrict = anyStrictA || anyStrictB;
    if (!(zTotal < -eps || (ciAbs(zTotal) <= eps && globalStrict))) return false;

    // Determine positive scaling factor `scale` matching `interp` to `(aCoeffs, aRhs)`.
    let scale: f64 = 1.0;
    let foundScale = false;
    v = 0;
    while (v < numVars) {
      let ic = interp.coeffs[v];
      if (ciAbs(ic) > eps) {
        scale = aCoeffs[v] / ic;
        foundScale = true;
        break;
      }
      v += 1;
    }
    if (foundScale) {
      if (scale <= eps) return false;
      v = 0;
      while (v < numVars) {
        if (ciAbs(aCoeffs[v] - scale * interp.coeffs[v]) > eps) return false;
        v += 1;
      }
      let scaledRhs = scale * interp.rhs;
      if (aRhs > scaledRhs + eps) return false;
      if (ciAbs(aRhs - scaledRhs) <= eps && interp.isStrict && !anyStrictA) return false;
      // Check refutation residual: scaledRhs + bRhs < 0 (or == 0 with strict).
      let refSum = scaledRhs + bRhs;
      if (!(refSum < -eps || (ciAbs(refSum) <= eps && (interp.isStrict || anyStrictB)))) return false;
    } else {
      // Constant interpolant: `0 <= interp.rhs` (true if >= 0, false if < 0).
      if (linConstrIsFalse(interp, eps)) {
        // Requires A alone to be UNSAT: aRhs < 0 (or == 0 with strict A)
        if (!(aRhs < -eps || (ciAbs(aRhs) <= eps && anyStrictA))) return false;
      } else if (linConstrIsTrue(interp, eps)) {
        // Requires B alone to be UNSAT: bRhs < 0 (or == 0 with strict B)
        if (!(bRhs < -eps || (ciAbs(bRhs) <= eps && anyStrictB))) return false;
      } else {
        return false;
      }
    }
  }

  // Optional semantic cross-check when within LraTableau capacity.
  let maxVars = setA.numVars if setA.numVars > setB.numVars else setB.numVars;
  if (maxVars <= LRA_MAX_USER_VARS && setA.count + setB.count + 1 < LRA_MAX_ROWS) {
    let emptySet = new LinConstraintSet(numVars, 1);
    let r1 = checkSetsUnsatSemantic(setA, emptySet, linConstrNegate(interp));
    if (r1 == 0) return false;
    let r2 = checkSetsUnsatSemantic(emptySet, setB, interp);
    if (r2 == 0) return false;
  }

  return true;
}

// Build a Craig interpolant directly from user-supplied nonnegative Farkas multipliers.
export function craigInterpolateFromWeights(
  numVars: i32,
  setA: LinConstraintSet,
  setB: LinConstraintSet,
  lambdaA: f64*,
  lambdaB: f64*
): CraigInterpResult {
  let res = new CraigInterpResult(CRAIG_ERROR, numVars, setA.count, setB.count);
  let shared = computeCraigSharedMask(numVars, setA, setB, CRAIG_ZERO_TOL);
  res.sharedMask = shared;

  unsafe {
    let rawCoeffs = alloc((numVars * 8) as usize) as f64*;
    let v: i32 = 0;
    while (v < numVars) { rawCoeffs[v] = 0.0; v += 1; }
    let aRhs: f64 = 0.0;
    let bRhs: f64 = 0.0;
    let anyStrictA = false;
    let anyStrictB = false;

    let i: i32 = 0;
    while (i < setA.count) {
      let w = lambdaA[i];
      if (w < -CRAIG_EPS) return res;
      let wc = 0.0 if w < 0.0 else w;
      res.lambdaA[i] = wc;
      if (wc > CRAIG_ZERO_TOL) {
        let off = i * setA.numVars;
        let lim = setA.numVars if setA.numVars < numVars else numVars;
        v = 0;
        while (v < lim) {
          rawCoeffs[v] = rawCoeffs[v] + wc * setA.coeffs[off + v];
          v += 1;
        }
        aRhs += wc * setA.rhs[i];
        if (setA.isStrict[i] != (0 as u8)) anyStrictA = true;
      }
      i += 1;
    }

    i = 0;
    while (i < setB.count) {
      let w = lambdaB[i];
      if (w < -CRAIG_EPS) return res;
      let wc = 0.0 if w < 0.0 else w;
      res.lambdaB[i] = wc;
      if (wc > CRAIG_ZERO_TOL) {
        bRhs += wc * setB.rhs[i];
        if (setB.isStrict[i] != (0 as u8)) anyStrictB = true;
      }
      i += 1;
    }

    let zExact = aRhs + bRhs;
    res.dualValue = zExact;
    let isUnsat = zExact < -CRAIG_ZERO_TOL || (ciAbs(zExact) <= CRAIG_ZERO_TOL && (anyStrictA || anyStrictB));
    if (!isUnsat) {
      res.status = CRAIG_CONSISTENT;
      return res;
    }

    // Strictly retain only shared variables.
    let cleaned = alloc((numVars * 8) as usize) as f64*;
    let anyNonZero = false;
    v = 0;
    while (v < numVars) {
      if (shared[v] != (0 as u8) && ciAbs(rawCoeffs[v]) > CRAIG_ZERO_TOL) {
        cleaned[v] = rawCoeffs[v];
        anyNonZero = true;
      } else {
        cleaned[v] = 0.0;
      }
      v += 1;
    }

    let interp: LinConstraint;
    if (!anyNonZero) {
      // Constant interpolant: false if A alone is UNSAT, true if B alone is UNSAT.
      if (aRhs < -CRAIG_ZERO_TOL || (ciAbs(aRhs) <= CRAIG_ZERO_TOL && anyStrictA)) {
        interp = linConstrZero(numVars, -1.0, false);
      } else {
        interp = linConstrZero(numVars, 0.0, false);
      }
    } else {
      let rawInterp = new LinConstraint(numVars, cleaned, aRhs, anyStrictA);
      interp = linConstrNormalize(rawInterp);
    }

    res.interpolant = interp;
    res.status = CRAIG_FOUND;
    res.verified = verifyCraigInterpolant(numVars, setA, setB, interp, res.lambdaA, res.lambdaB, 1.0e-5);
  }
  return res;
}

// Helper: pivot row `leaveRow` and column `enterCol` in a flat `(numRows+1) x (numCols+1)` tableau.
function simplexPivotFlat(mat: f64*, basic: i32*, numRows: i32, numCols: i32, leaveRow: i32, enterCol: i32): void {
  let stride = numCols + 1;
  unsafe {
    let pOff = leaveRow * stride;
    let pVal = mat[pOff + enterCol];
    let c: i32 = 0;
    while (c <= numCols) {
      mat[pOff + c] = mat[pOff + c] / pVal;
      c += 1;
    }
    mat[pOff + enterCol] = 1.0;
    let r: i32 = 0;
    while (r <= numRows) {
      if (r != leaveRow) {
        let rOff = r * stride;
        let factor = mat[rOff + enterCol];
        if (ciAbs(factor) > 1.0e-15) {
          c = 0;
          while (c <= numCols) {
            mat[rOff + c] = mat[rOff + c] - factor * mat[pOff + c];
            c += 1;
          }
          mat[rOff + enterCol] = 0.0;
        }
      }
      r += 1;
    }
    basic[leaveRow] = enterCol;
  }
}

// Run simplex optimization loop on objective row `numRows` over columns `0..m-1`.
function simplexOptimizeFlat(mat: f64*, basic: i32*, numRows: i32, numCols: i32, m: i32, maxPivots: i32): void {
  let stride = numCols + 1;
  let objOff = numRows * stride;
  let iter: i32 = 0;
  unsafe {
    while (iter < maxPivots) {
      // Choose most negative reduced cost (falling back to smallest index on ties).
      let enterCol: i32 = -1;
      let minCost: f64 = -CRAIG_EPS;
      let c: i32 = 0;
      while (c < m) {
        let rc = mat[objOff + c];
        if (rc < minCost) {
          minCost = rc;
          enterCol = c;
        }
        c += 1;
      }
      if (enterCol < 0) return;

      let leaveRow: i32 = -1;
      let minRatio: f64 = 1.0e300;
      let leaveBasic: i32 = numCols + 1;
      let r: i32 = 0;
      while (r < numRows) {
        let coeff = mat[r * stride + enterCol];
        if (coeff > CRAIG_EPS) {
          let rhsVal = mat[r * stride + numCols];
          if (rhsVal < 0.0) rhsVal = 0.0;
          let ratio = rhsVal / coeff;
          if (ratio < minRatio - 1.0e-12 || (ciAbs(ratio - minRatio) <= 1.0e-12 && basic[r] < leaveBasic)) {
            minRatio = ratio;
            leaveRow = r;
            leaveBasic = basic[r];
          }
        }
        r += 1;
      }
      if (leaveRow < 0) return;
      simplexPivotFlat(mat, basic, numRows, numCols, leaveRow, enterCol);
      iter += 1;
    }
  }
}

// Primary Craig interpolation entrypoint using Two-Phase Simplex on the Farkas dual LP.
// Synthesizes interpolant I over ONLY shared variables `vars(A) cap vars(B)` such that:
//   A |= I   and   I /\ B |= false.
export function craigInterpolate(numVars: i32, setA: LinConstraintSet, setB: LinConstraintSet): CraigInterpResult {
  let mA = setA.count;
  let mB = setB.count;
  let m = mA + mB;
  let res = new CraigInterpResult(CRAIG_CONSISTENT, numVars, mA, mB);
  res.sharedMask = computeCraigSharedMask(numVars, setA, setB, CRAIG_ZERO_TOL);
  if (m == 0) return res;

  // Compact active variable indices that appear in A or B so LP row count stays minimal.
  unsafe {
    let activeIdx = alloc(((numVars if numVars > 0 else 1) * 4) as usize) as i32*;
    let n: i32 = 0;
    let v: i32 = 0;
    while (v < numVars) {
      let seen = false;
      let i: i32 = 0;
      while (!seen && i < mA) {
        if (v < setA.numVars && ciAbs(setA.coeffs[i * setA.numVars + v]) > 1.0e-12) seen = true;
        i += 1;
      }
      i = 0;
      while (!seen && i < mB) {
        if (v < setB.numVars && ciAbs(setB.coeffs[i * setB.numVars + v]) > 1.0e-12) seen = true;
        i += 1;
      }
      if (seen) {
        activeIdx[n] = v;
        n += 1;
      }
      v += 1;
    }

    // LP structure:
    //   Rows 0..n-1: sum_i (C_{i, active[j]} + shift_j) * lambda_i + a_j = shift_j
    //   Row n:       sum_i lambda_i + a_n = 1
    //   Objective:   minimize sum_i d_eff[i] * lambda_i
    let numRows = n + 1;
    let numCols = m + numRows;
    let stride = numCols + 1;
    let matSize = (numRows + 1) * stride;
    let mat = alloc((matSize * 8) as usize) as f64*;
    let basic = alloc((numRows * 4) as usize) as i32*;
    let dExact = alloc((m * 8) as usize) as f64*;
    let dEff = alloc((m * 8) as usize) as f64*;

    let z: i32 = 0;
    while (z < matSize) { mat[z] = 0.0; z += 1; }

    let i: i32 = 0;
    while (i < mA) {
      dExact[i] = setA.rhs[i];
      dEff[i] = setA.rhs[i] - (CRAIG_STRICT_TIE if setA.isStrict[i] != (0 as u8) else 0.0);
      i += 1;
    }
    i = 0;
    while (i < mB) {
      dExact[mA + i] = setB.rhs[i];
      dEff[mA + i] = setB.rhs[i] - (CRAIG_STRICT_TIE if setB.isStrict[i] != (0 as u8) else 0.0);
      i += 1;
    }

    // Populate shifted balance rows 0..n-1.
    let j: i32 = 0;
    while (j < n) {
      let gv = activeIdx[j];
      let maxAbs: f64 = 0.0;
      i = 0;
      while (i < m) {
        let cv: f64 = 0.0;
        if (i < mA) {
          if (gv < setA.numVars) cv = setA.coeffs[i * setA.numVars + gv];
        } else {
          let bi = i - mA;
          if (gv < setB.numVars) cv = setB.coeffs[bi * setB.numVars + gv];
        }
        maxAbs = ciMax(maxAbs, ciAbs(cv));
        i += 1;
      }
      let shift = ciMax(1.0, maxAbs + 1.0);
      let rOff = j * stride;
      i = 0;
      while (i < m) {
        let cv: f64 = 0.0;
        if (i < mA) {
          if (gv < setA.numVars) cv = setA.coeffs[i * setA.numVars + gv];
        } else {
          let bi = i - mA;
          if (gv < setB.numVars) cv = setB.coeffs[bi * setB.numVars + gv];
        }
        mat[rOff + i] = cv + shift;
        i += 1;
      }
      let aCol = m + j;
      mat[rOff + aCol] = 1.0;
      mat[rOff + numCols] = shift;
      basic[j] = aCol;
      j += 1;
    }

    // Row n: sum_i lambda_i = 1
    let rnOff = n * stride;
    i = 0;
    while (i < m) {
      mat[rnOff + i] = 1.0;
      i += 1;
    }
    let aColN = m + n;
    mat[rnOff + aColN] = 1.0;
    mat[rnOff + numCols] = 1.0;
    basic[n] = aColN;

    // Phase I: minimize sum(artificials).
    let objOff = numRows * stride;
    let r: i32 = 0;
    while (r < numRows) {
      let rOff = r * stride;
      let c: i32 = 0;
      while (c < m) {
        mat[objOff + c] = mat[objOff + c] - mat[rOff + c];
        c += 1;
      }
      mat[objOff + numCols] = mat[objOff + numCols] - mat[rOff + numCols];
      r += 1;
    }
    simplexOptimizeFlat(mat, basic, numRows, numCols, m, CRAIG_MAX_PIVOTS);

    if (mat[objOff + numCols] < -1.0e-5) {
      res.status = CRAIG_CONSISTENT;
      return res;
    }

    // Phase II: minimize sum_i dEff[i] * lambda_i.
    let c: i32 = 0;
    while (c <= numCols) { mat[objOff + c] = 0.0; c += 1; }
    i = 0;
    while (i < m) { mat[objOff + i] = dEff[i]; i += 1; }
    r = 0;
    while (r < numRows) {
      let bv = basic[r];
      if (bv < m) {
        let rc = mat[objOff + bv];
        if (ciAbs(rc) > 1.0e-15) {
          let rOff = r * stride;
          c = 0;
          while (c <= numCols) {
            mat[objOff + c] = mat[objOff + c] - rc * mat[rOff + c];
            c += 1;
          }
        }
      }
      r += 1;
    }
    simplexOptimizeFlat(mat, basic, numRows, numCols, m, CRAIG_MAX_PIVOTS);

    // Extract primal multipliers lambda >= 0.
    let lam = alloc((m * 8) as usize) as f64*;
    i = 0;
    while (i < m) { lam[i] = 0.0; i += 1; }
    r = 0;
    while (r < numRows) {
      let bv = basic[r];
      if (bv < m) {
        let val = mat[r * stride + numCols];
        lam[bv] = 0.0 if val < 0.0 else val;
      }
      r += 1;
    }

    // Verify variable balance & normalization residuals independently before trusting LP output.
    let lamSum: f64 = 0.0;
    i = 0;
    while (i < m) { lamSum += lam[i]; i += 1; }
    if (lamSum <= 1.0e-6) {
      res.status = CRAIG_CONSISTENT;
      return res;
    }
    j = 0;
    while (j < n) {
      let gv = activeIdx[j];
      let bal: f64 = 0.0;
      i = 0;
      while (i < m) {
        let cv: f64 = 0.0;
        if (i < mA) {
          if (gv < setA.numVars) cv = setA.coeffs[i * setA.numVars + gv];
        } else {
          let bi = i - mA;
          if (gv < setB.numVars) cv = setB.coeffs[bi * setB.numVars + gv];
        }
        bal += lam[i] * cv;
        i += 1;
      }
      if (ciAbs(bal) > 1.0e-5) {
        res.status = CRAIG_CONSISTENT;
        return res;
      }
      j += 1;
    }

    let lamA = alloc(((mA if mA > 0 else 1) * 8) as usize) as f64*;
    let lamB = alloc(((mB if mB > 0 else 1) * 8) as usize) as f64*;
    i = 0;
    while (i < mA) { lamA[i] = lam[i]; i += 1; }
    i = 0;
    while (i < mB) { lamB[i] = lam[mA + i]; i += 1; }

    return craigInterpolateFromWeights(numVars, setA, setB, lamA, lamB);
  }
}

// Compute a clean integer-rounded Craig interpolant when coefficients and rhs are close to ints.
export function craigTryTightenToInt(c: LinConstraint): LinConstraint {
  let nv = c.numVars;
  unsafe {
    let maxAbs: f64 = 0.0;
    let i: i32 = 0;
    while (i < nv) {
      maxAbs = ciMax(maxAbs, ciAbs(c.coeffs[i]));
      i += 1;
    }
    if (maxAbs <= CRAIG_ZERO_TOL) return c;
    let scales = alloc(24 as usize) as i32*;
    scales[0] = 1; scales[1] = 2; scales[2] = 3;
    scales[3] = 4; scales[4] = 6; scales[5] = 12;
    let si: i32 = 0;
    while (si < 6) {
      let sc = scales[si] as f64;
      let ok = true;
      let cs = alloc((nv * 8) as usize) as f64*;
      i = 0;
      while (i < nv) {
        let scaled = c.coeffs[i] * sc;
        let ri = ciRoundI32(scaled);
        if (ciAbs(scaled - (ri as f64)) > 1.0e-5) {
          ok = false;
          break;
        }
        cs[i] = ri as f64;
        i += 1;
      }
      if (ok) {
        let sr = c.rhs * sc;
        let rr = ciRoundI32(sr);
        if (ciAbs(sr - (rr as f64)) <= 1.0e-5) {
          return new LinConstraint(nv, cs, rr as f64, c.isStrict);
        }
      }
      si += 1;
    }
  }
  return c;
}

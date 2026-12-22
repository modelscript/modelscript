// SPDX-License-Identifier: AGPL-3.0-or-later
// Dutertre-de Moura Exact Rational (i64/i64 with GCD normalization) + Delta-Infinitesimal
// General Simplex solver with Bland's anti-cycling rule, incremental push/pop,
// and exact integer-cleared Farkas proof extraction (weak & strict inequalities).
// Stage-0 compatible: flat SoA linear-memory arenas, zero generics.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import { absI64, gcdI64 } from "./ai-domains";
import { LraCertData, verifyLraIntFarkasCert } from "./cert";

export const DLRA_UNSAT: i32 = 0;
export const DLRA_SAT: i32 = 1;
export const DLRA_UNKNOWN: i32 = 2;

export const DLRA_OP_LE: i32 = 0;
export const DLRA_OP_LT: i32 = 1;
export const DLRA_OP_GE: i32 = 2;
export const DLRA_OP_GT: i32 = 3;
export const DLRA_OP_EQ: i32 = 4;

export const DLRA_MAX_USER_VARS: i32 = 24;
export const DLRA_MAX_ROWS: i32 = 32;
export const DLRA_MAX_VARS: i32 = 56; // 24 user + 32 slack
export const DLRA_MAX_ORIG: i32 = 64;
const DLRA_MAX_PUSH: i32 = 16;

const DLRA_SAFE_LIM: i64 = 1073741824 as i64; // 2^30
const DLRA_MUL_LIM: i64 = 4000000000000000000 as i64;

const DLC_NONE: i32 = 0;
const DLC_BOUND: i32 = 1;
const DLC_CONST: i32 = 2;
const DLC_ROW: i32 = 3;

function dratNorm(numIn: i64, denIn: i64, outN: i64*, outD: i64*, ovfOut: i32*): void {
  if (denIn == (0 as i64)) {
    unsafe {
      ovfOut[0] = 1;
      outN[0] = 0 as i64;
      outD[0] = 1 as i64;
    }
    return;
  }
  let n = numIn;
  let d = denIn;
  if (n == (0 as i64)) {
    unsafe { outN[0] = 0 as i64; outD[0] = 1 as i64; }
    return;
  }
  if (d < (0 as i64)) {
    n = -n;
    d = -d;
  }
  let g = gcdI64(n, d);
  if (g > (1 as i64)) {
    n = n / g;
    d = d / g;
  }
  if (absI64(n) > DLRA_SAFE_LIM || d > DLRA_SAFE_LIM) {
    unsafe { ovfOut[0] = 1; }
  }
  unsafe { outN[0] = n; outD[0] = d; }
}

function dmulI64(a: i64, b: i64, ovfOut: i32*): i64 {
  if (a == (0 as i64) || b == (0 as i64)) return 0 as i64;
  let aa = absI64(a);
  let ab = absI64(b);
  if (aa > DLRA_MUL_LIM / ab) {
    unsafe { ovfOut[0] = 1; }
    return 0 as i64;
  }
  return a * b;
}

function daddI64(a: i64, b: i64, ovfOut: i32*): i64 {
  if (b > (0 as i64) && a > DLRA_MUL_LIM - b) {
    unsafe { ovfOut[0] = 1; }
    return 0 as i64;
  }
  if (b < (0 as i64) && a < -DLRA_MUL_LIM - b) {
    unsafe { ovfOut[0] = 1; }
    return 0 as i64;
  }
  return a + b;
}

function dratAdd(an: i64, ad: i64, bn: i64, bd: i64, outN: i64*, outD: i64*, ovfOut: i32*): void {
  unsafe {
    if (an == (0 as i64)) { outN[0] = bn; outD[0] = bd; return; }
    if (bn == (0 as i64)) { outN[0] = an; outD[0] = ad; return; }
  }
  let g = gcdI64(ad, bd);
  let da = ad / g;
  let db = bd / g;
  let t1 = dmulI64(an, db, ovfOut);
  let t2 = dmulI64(bn, da, ovfOut);
  let nn = daddI64(t1, t2, ovfOut);
  let nd = dmulI64(da, bd, ovfOut);
  unsafe { if (ovfOut[0] != 0) { outN[0] = 0 as i64; outD[0] = 1 as i64; return; } }
  dratNorm(nn, nd, outN, outD, ovfOut);
}

function dratSub(an: i64, ad: i64, bn: i64, bd: i64, outN: i64*, outD: i64*, ovfOut: i32*): void {
  dratAdd(an, ad, -bn, bd, outN, outD, ovfOut);
}

function dratMul(an: i64, ad: i64, bn: i64, bd: i64, outN: i64*, outD: i64*, ovfOut: i32*): void {
  unsafe { if (an == (0 as i64) || bn == (0 as i64)) { outN[0] = 0 as i64; outD[0] = 1 as i64; return; } }
  let g1 = gcdI64(an, bd);
  let g2 = gcdI64(bn, ad);
  let nn = dmulI64(an / g1, bn / g2, ovfOut);
  let nd = dmulI64(ad / g2, bd / g1, ovfOut);
  unsafe { if (ovfOut[0] != 0) { outN[0] = 0 as i64; outD[0] = 1 as i64; return; } }
  dratNorm(nn, nd, outN, outD, ovfOut);
}

function dratDiv(an: i64, ad: i64, bn: i64, bd: i64, outN: i64*, outD: i64*, ovfOut: i32*): void {
  unsafe { if (bn == (0 as i64)) { ovfOut[0] = 1; outN[0] = 0 as i64; outD[0] = 1 as i64; return; } }
  dratMul(an, ad, bd, bn, outN, outD, ovfOut);
}

function dratCmp(an: i64, ad: i64, bn: i64, bd: i64, ovfOut: i32*): i32 {
  if (an == bn && ad == bd) return 0;
  let g = gcdI64(ad, bd);
  let l = dmulI64(an, bd / g, ovfOut);
  let r = dmulI64(bn, ad / g, ovfOut);
  unsafe { if (ovfOut[0] != 0) return 0; }
  if (l < r) return -1;
  if (l > r) return 1;
  return 0;
}

function ddeltaCmp(
  arn: i64, ard: i64, adn: i64, add: i64,
  brn: i64, brd: i64, bdn: i64, bdd: i64,
  ovfOut: i32*
): i32 {
  let c = dratCmp(arn, ard, brn, brd, ovfOut);
  unsafe { if (c != 0 || ovfOut[0] != 0) return c; }
  return dratCmp(adn, add, bdn, bdd, ovfOut);
}

function dlcmI64(a: i64, b: i64, ovfOut: i32*): i64 {
  let aa = absI64(a);
  let ab = absI64(b);
  if (aa == (0 as i64) || ab == (0 as i64)) return 1 as i64;
  let g = gcdI64(aa, ab);
  return dmulI64(aa / g, ab, ovfOut);
}

// Exact integer-cleared Farkas witness supporting both weak (`<=`) and strict (`<`) inequalities.
// Each row `t` encodes `sum_{v < numVars} coeffs[t*numVars + v] * x_v <= rhs[t]` (or `<` if isStrict[t] != 0)
// with strictly positive integer weight `weights[t] > 0`.
export class DeltaFarkasWitness {
  numVars: i32;
  termCount: i32;
  coeffs: i64*;
  rhs: i64*;
  isStrict: u8*;
  weights: i64*;
  litTags: i32*;
  rhsSum: i64;
  hasStrict: bool;

  constructor(
    numVars: i32,
    termCount: i32,
    coeffs: i64*,
    rhs: i64*,
    isStrict: u8*,
    weights: i64*,
    litTags: i32*
  ) {
    this.numVars = numVars;
    this.termCount = termCount;
    this.coeffs = coeffs;
    this.rhs = rhs;
    this.isStrict = isStrict;
    this.weights = weights;
    this.litTags = litTags;
    this.rhsSum = 0 as i64;
    this.hasStrict = false;
  }
}

// Independent TCB verifier for an exact integer-cleared weak/strict Farkas refutation.
export function verifyDeltaFarkasWitness(w: DeltaFarkasWitness): bool {
  if (w.numVars <= 0 || w.termCount <= 0) return false;
  unsafe {
    let colSum = alloc((w.numVars as usize) * 8) as i64*;
    for (let v = 0; v < w.numVars; v += 1) colSum[v] = 0 as i64;
    let rSum: i64 = 0 as i64;
    let anyStrict = false;
    let ovf = alloc(4 as usize) as i32*;
    ovf[0] = 0;
    for (let t = 0; t < w.termCount; t += 1) {
      let wt = w.weights[t];
      if (wt <= (0 as i64)) return false;
      if (w.isStrict[t] != (0 as u8)) anyStrict = true;
      let rOff = t * w.numVars;
      for (let v = 0; v < w.numVars; v += 1) {
        let term = dmulI64(wt, w.coeffs[rOff + v], ovf);
        colSum[v] = daddI64(colSum[v], term, ovf);
      }
      let rTerm = dmulI64(wt, w.rhs[t], ovf);
      rSum = daddI64(rSum, rTerm, ovf);
      if (ovf[0] != 0) return false;
    }
    for (let v = 0; v < w.numVars; v += 1) {
      if (colSum[v] != (0 as i64)) return false;
    }
    w.rhsSum = rSum;
    w.hasStrict = anyStrict;
    if (rSum < (0 as i64)) return true;
    if (rSum == (0 as i64) && anyStrict) return true;
    return false;
  }
}

export class DeltaLraSimplex {
  userCount: i32;
  totalVars: i32;
  rowCount: i32;
  varPtrs: usize*;
  varLens: i32*;
  rowBasic: i32*;
  cN: i64*;
  cD: i64*;
  // Bounds `(r, d)` and the literal tag that set each active bound
  hasLo: u8*;
  loRN: i64*;
  loRD: i64*;
  loDN: i64*;
  loDD: i64*;
  loTag: i32*;
  hasHi: u8*;
  hiRN: i64*;
  hiRD: i64*;
  hiDN: i64*;
  hiDD: i64*;
  hiTag: i32*;
  // Current model values `(r, d)`
  valRN: i64*;
  valRD: i64*;
  valDN: i64*;
  valDD: i64*;
  isBasic: u8*;
  // Conflict status
  conflictKind: i32;
  conflictVar: i32;
  conflictRow: i32;
  conflictLow: bool;
  conflictRhsN: i64;
  conflictRhsD: i64;
  conflictTag: i32;
  unsat: bool;
  overflowed: bool;
  // Incremental push/pop snapshot stack
  snapCount: i32;
  snaps: usize*;

  constructor() {
    this.userCount = 0;
    this.totalVars = DLRA_MAX_USER_VARS;
    this.rowCount = 0;
    this.conflictKind = DLC_NONE;
    this.conflictVar = -1;
    this.conflictRow = -1;
    this.conflictLow = false;
    this.conflictRhsN = 0 as i64;
    this.conflictRhsD = 1 as i64;
    this.conflictTag = 0;
    this.unsat = false;
    this.overflowed = false;
    this.snapCount = 0;

    let cells = (DLRA_MAX_ROWS * DLRA_MAX_VARS) as usize;
    let vCap = DLRA_MAX_VARS as usize;
    unsafe {
      this.varPtrs = alloc((DLRA_MAX_USER_VARS as usize) * 8) as usize*;
      this.varLens = alloc((DLRA_MAX_USER_VARS as usize) * 4) as i32*;
      this.rowBasic = alloc((DLRA_MAX_ROWS as usize) * 4) as i32*;
      this.cN = alloc(cells * 8) as i64*;
      this.cD = alloc(cells * 8) as i64*;

      this.hasLo = alloc(vCap) as u8*;
      this.loRN = alloc(vCap * 8) as i64*;
      this.loRD = alloc(vCap * 8) as i64*;
      this.loDN = alloc(vCap * 8) as i64*;
      this.loDD = alloc(vCap * 8) as i64*;
      this.loTag = alloc(vCap * 4) as i32*;

      this.hasHi = alloc(vCap) as u8*;
      this.hiRN = alloc(vCap * 8) as i64*;
      this.hiRD = alloc(vCap * 8) as i64*;
      this.hiDN = alloc(vCap * 8) as i64*;
      this.hiDD = alloc(vCap * 8) as i64*;
      this.hiTag = alloc(vCap * 4) as i32*;

      this.valRN = alloc(vCap * 8) as i64*;
      this.valRD = alloc(vCap * 8) as i64*;
      this.valDN = alloc(vCap * 8) as i64*;
      this.valDD = alloc(vCap * 8) as i64*;
      this.isBasic = alloc(vCap) as u8*;
      this.snaps = alloc((DLRA_MAX_PUSH as usize) * 8) as usize*;
    }
    this.clearState();
  }

  private clearState(): void {
    this.userCount = 0;
    this.totalVars = DLRA_MAX_USER_VARS;
    this.rowCount = 0;
    this.conflictKind = DLC_NONE;
    this.conflictVar = -1;
    this.conflictRow = -1;
    this.conflictLow = false;
    this.conflictRhsN = 0 as i64;
    this.conflictRhsD = 1 as i64;
    this.conflictTag = 0;
    this.unsat = false;
    this.overflowed = false;
    unsafe {
      for (let i = 0; i < DLRA_MAX_VARS; i += 1) {
        this.hasLo[i] = 0 as u8;
        this.loRN[i] = 0 as i64; this.loRD[i] = 1 as i64;
        this.loDN[i] = 0 as i64; this.loDD[i] = 1 as i64;
        this.loTag[i] = 0;
        this.hasHi[i] = 0 as u8;
        this.hiRN[i] = 0 as i64; this.hiRD[i] = 1 as i64;
        this.hiDN[i] = 0 as i64; this.hiDD[i] = 1 as i64;
        this.hiTag[i] = 0;
        this.valRN[i] = 0 as i64; this.valRD[i] = 1 as i64;
        this.valDN[i] = 0 as i64; this.valDD[i] = 1 as i64;
        this.isBasic[i] = 0 as u8;
      }
      let totalCells = DLRA_MAX_ROWS * DLRA_MAX_VARS;
      for (let i = 0; i < totalCells; i += 1) {
        this.cN[i] = 0 as i64;
        this.cD[i] = 1 as i64;
      }
      for (let r = 0; r < DLRA_MAX_ROWS; r += 1) {
        this.rowBasic[r] = -1;
      }
    }
  }

  reset(): void {
    this.snapCount = 0;
    this.clearState();
  }

  copyFrom(src: DeltaLraSimplex): void {
    this.userCount = src.userCount;
    this.totalVars = src.totalVars;
    this.rowCount = src.rowCount;
    this.conflictKind = src.conflictKind;
    this.conflictVar = src.conflictVar;
    this.conflictRow = src.conflictRow;
    this.conflictLow = src.conflictLow;
    this.conflictRhsN = src.conflictRhsN;
    this.conflictRhsD = src.conflictRhsD;
    this.conflictTag = src.conflictTag;
    this.unsat = src.unsat;
    this.overflowed = src.overflowed;
    unsafe {
      for (let i = 0; i < src.userCount; i += 1) {
        this.varPtrs[i] = src.varPtrs[i];
        this.varLens[i] = src.varLens[i];
      }
      for (let r = 0; r < src.rowCount; r += 1) {
        this.rowBasic[r] = src.rowBasic[r];
      }
      let totalCells = src.rowCount * DLRA_MAX_VARS;
      for (let i = 0; i < totalCells; i += 1) {
        this.cN[i] = src.cN[i];
        this.cD[i] = src.cD[i];
      }
      for (let r = src.rowCount; r < DLRA_MAX_ROWS; r += 1) {
        this.rowBasic[r] = -1;
        let rOff = r * DLRA_MAX_VARS;
        for (let j = 0; j < DLRA_MAX_VARS; j += 1) {
          this.cN[rOff + j] = 0 as i64;
          this.cD[rOff + j] = 1 as i64;
        }
      }
      for (let v = 0; v < DLRA_MAX_VARS; v += 1) {
        this.hasLo[v] = src.hasLo[v];
        this.loRN[v] = src.loRN[v]; this.loRD[v] = src.loRD[v];
        this.loDN[v] = src.loDN[v]; this.loDD[v] = src.loDD[v];
        this.loTag[v] = src.loTag[v];
        this.hasHi[v] = src.hasHi[v];
        this.hiRN[v] = src.hiRN[v]; this.hiRD[v] = src.hiRD[v];
        this.hiDN[v] = src.hiDN[v]; this.hiDD[v] = src.hiDD[v];
        this.hiTag[v] = src.hiTag[v];
        this.valRN[v] = src.valRN[v]; this.valRD[v] = src.valRD[v];
        this.valDN[v] = src.valDN[v]; this.valDD[v] = src.valDD[v];
        this.isBasic[v] = src.isBasic[v];
      }
    }
  }

  clone(): DeltaLraSimplex {
    let cp = new DeltaLraSimplex();
    cp.copyFrom(this);
    return cp;
  }

  push(): void {
    if (this.snapCount >= DLRA_MAX_PUSH) return;
    let cp = this.clone();
    unsafe { this.snaps[this.snapCount] = cp as usize; }
    this.snapCount = this.snapCount + 1;
  }

  pop(): void {
    if (this.snapCount <= 0) return;
    this.snapCount = this.snapCount - 1;
    unsafe {
      let cp = this.snaps[this.snapCount] as DeltaLraSimplex;
      this.copyFrom(cp);
    }
  }

  internVar(name: String): i32 {
    unsafe {
      for (let i = 0; i < this.userCount; i += 1) {
        if (bytesSliceEqual(this.varPtrs[i], this.varLens[i], name.data as usize, name.len as i32)) {
          return i;
        }
      }
      if (this.userCount >= DLRA_MAX_USER_VARS) return -1;
      let id = this.userCount;
      this.varPtrs[id] = name.data as usize;
      this.varLens[id] = name.len as i32;
      this.userCount = id + 1;
      return id;
    }
  }

  private tightenLo(v: i32, rn: i64, rd: i64, dn: i64, dd: i64, tag: i32): bool {
    unsafe {
      let ovf = alloc(4 as usize) as i32*;
      ovf[0] = 0;
      if (this.hasLo[v] == (0 as u8) || ddeltaCmp(rn, rd, dn, dd, this.loRN[v], this.loRD[v], this.loDN[v], this.loDD[v], ovf) > 0) {
        if (ovf[0] != 0) { this.overflowed = true; return false; }
        this.hasLo[v] = 1 as u8;
        this.loRN[v] = rn; this.loRD[v] = rd;
        this.loDN[v] = dn; this.loDD[v] = dd;
        this.loTag[v] = tag;
        if (this.hasHi[v] != (0 as u8) && ddeltaCmp(this.loRN[v], this.loRD[v], this.loDN[v], this.loDD[v], this.hiRN[v], this.hiRD[v], this.hiDN[v], this.hiDD[v], ovf) > 0) {
          if (ovf[0] != 0) { this.overflowed = true; return false; }
          this.unsat = true;
          this.conflictKind = DLC_BOUND;
          this.conflictVar = v;
          return false;
        }
      }
      return ovf[0] == 0;
    }
  }

  private tightenHi(v: i32, rn: i64, rd: i64, dn: i64, dd: i64, tag: i32): bool {
    unsafe {
      let ovf = alloc(4 as usize) as i32*;
      ovf[0] = 0;
      if (this.hasHi[v] == (0 as u8) || ddeltaCmp(rn, rd, dn, dd, this.hiRN[v], this.hiRD[v], this.hiDN[v], this.hiDD[v], ovf) < 0) {
        if (ovf[0] != 0) { this.overflowed = true; return false; }
        this.hasHi[v] = 1 as u8;
        this.hiRN[v] = rn; this.hiRD[v] = rd;
        this.hiDN[v] = dn; this.hiDD[v] = dd;
        this.hiTag[v] = tag;
        if (this.hasLo[v] != (0 as u8) && ddeltaCmp(this.loRN[v], this.loRD[v], this.loDN[v], this.loDD[v], this.hiRN[v], this.hiRD[v], this.hiDN[v], this.hiDD[v], ovf) > 0) {
          if (ovf[0] != 0) { this.overflowed = true; return false; }
          this.unsat = true;
          this.conflictKind = DLC_BOUND;
          this.conflictVar = v;
          return false;
        }
      }
      return ovf[0] == 0;
    }
  }

  // Exact rational constraint assertion: `sum (coeffsN[v]/coeffsD[v]) * x_v <op> rhsN/rhsD`.
  // Strict inequalities (`<`, `>`) use infinitesimal delta bounds (real LRA, NOT integer LIA!).
  assertLinearRat(
    coeffsN: i64*,
    coeffsD: i64*,
    numVars: i32,
    op: i32,
    rhsN: i64,
    rhsD: i64,
    litTag: i32
  ): bool {
    if (this.unsat || this.overflowed) return false;
    unsafe {
      let ovf = alloc(4 as usize) as i32*;
      ovf[0] = 0;
      let rN = alloc(8 as usize) as i64*;
      let rD = alloc(8 as usize) as i64*;
      dratNorm(rhsN, rhsD, rN, rD, ovf);
      if (ovf[0] != 0) { this.overflowed = true; return false; }

      let n = numVars if numVars < DLRA_MAX_USER_VARS else DLRA_MAX_USER_VARS;
      if (n > this.userCount) this.userCount = n;
      let nzCount = 0;
      let lastV = -1;
      for (let v = 0; v < n; v += 1) {
        if (coeffsN[v] != (0 as i64)) {
          nzCount += 1;
          lastV = v;
        }
      }
      if (nzCount == 0) {
        let cmp = dratCmp(0 as i64, 1 as i64, rN[0], rD[0], ovf);
        if (ovf[0] != 0) { this.overflowed = true; return false; }
        let ok = true;
        if (op == DLRA_OP_LE) ok = cmp <= 0;
        else if (op == DLRA_OP_LT) ok = cmp < 0;
        else if (op == DLRA_OP_GE) ok = cmp >= 0;
        else if (op == DLRA_OP_GT) ok = cmp > 0;
        else if (op == DLRA_OP_EQ) ok = cmp == 0;
        if (!ok) {
          this.unsat = true;
          this.conflictKind = DLC_CONST;
          this.conflictRhsN = rN[0];
          this.conflictRhsD = rD[0];
          this.conflictTag = litTag;
        }
        return ok;
      }

      if (nzCount == 1) {
        let aN = alloc(8 as usize) as i64*;
        let aD = alloc(8 as usize) as i64*;
        dratNorm(coeffsN[lastV], coeffsD[lastV], aN, aD, ovf);
        let bN = alloc(8 as usize) as i64*;
        let bD = alloc(8 as usize) as i64*;
        dratDiv(rN[0], rD[0], aN[0], aD[0], bN, bD, ovf);
        if (ovf[0] != 0) { this.overflowed = true; return false; }
        if (op == DLRA_OP_EQ) {
          return this.tightenLo(lastV, bN[0], bD[0], 0 as i64, 1 as i64, litTag) &&
                 this.tightenHi(lastV, bN[0], bD[0], 0 as i64, 1 as i64, litTag);
        }
        let isUpper = ((op == DLRA_OP_LE || op == DLRA_OP_LT) && aN[0] > (0 as i64)) ||
                      ((op == DLRA_OP_GE || op == DLRA_OP_GT) && aN[0] < (0 as i64));
        let isStrict = op == DLRA_OP_LT || op == DLRA_OP_GT;
        if (isUpper) {
          let dn: i64 = (-1 as i64) if isStrict else (0 as i64);
          return this.tightenHi(lastV, bN[0], bD[0], dn, 1 as i64, litTag);
        }
        let dn: i64 = (1 as i64) if isStrict else (0 as i64);
        return this.tightenLo(lastV, bN[0], bD[0], dn, 1 as i64, litTag);
      }

      if (this.rowCount >= DLRA_MAX_ROWS || this.totalVars >= DLRA_MAX_VARS) {
        this.overflowed = true;
        return false;
      }
      let r = this.rowCount;
      let s = this.totalVars;
      this.rowCount = r + 1;
      this.totalVars = s + 1;
      this.rowBasic[r] = s;
      this.isBasic[s] = 1 as u8;
      let rOff = r * DLRA_MAX_VARS;
      let tmpN = alloc(8 as usize) as i64*;
      let tmpD = alloc(8 as usize) as i64*;
      let pN = alloc(8 as usize) as i64*;
      let pD = alloc(8 as usize) as i64*;

      // s - sum(a_v * x_v) = 0 => c[s] = -1, c[v] = a_v
      this.cN[rOff + s] = -1 as i64;
      this.cD[rOff + s] = 1 as i64;
      for (let v = 0; v < n; v += 1) {
        if (coeffsN[v] == (0 as i64)) continue;
        let avN = alloc(8 as usize) as i64*;
        let avD = alloc(8 as usize) as i64*;
        dratNorm(coeffsN[v], coeffsD[v], avN, avD, ovf);
        if (this.isBasic[v] != (0 as u8)) {
          let br = -1;
          for (let ri = 0; ri < r; ri += 1) {
            if (this.rowBasic[ri] == v) { br = ri; break; }
          }
          if (br >= 0) {
            let brOff = br * DLRA_MAX_VARS;
            for (let j = 0; j < s; j += 1) {
              if (j != v && this.cN[brOff + j] != (0 as i64)) {
                dratMul(avN[0], avD[0], this.cN[brOff + j], this.cD[brOff + j], pN, pD, ovf);
                dratAdd(this.cN[rOff + j], this.cD[rOff + j], pN[0], pD[0], tmpN, tmpD, ovf);
                this.cN[rOff + j] = tmpN[0];
                this.cD[rOff + j] = tmpD[0];
              }
            }
          }
        } else {
          dratAdd(this.cN[rOff + v], this.cD[rOff + v], avN[0], avD[0], tmpN, tmpD, ovf);
          this.cN[rOff + v] = tmpN[0];
          this.cD[rOff + v] = tmpD[0];
        }
      }
      if (ovf[0] != 0) { this.overflowed = true; return false; }

      // Initial value of slack s = sum_{j != s} c[r, j] * val[j]
      let vn: i64 = 0 as i64;
      let vd: i64 = 1 as i64;
      let vdn: i64 = 0 as i64;
      let vdd: i64 = 1 as i64;
      for (let j = 0; j < s; j += 1) {
        if (this.cN[rOff + j] != (0 as i64)) {
          dratMul(this.cN[rOff + j], this.cD[rOff + j], this.valRN[j], this.valRD[j], pN, pD, ovf);
          dratAdd(vn, vd, pN[0], pD[0], tmpN, tmpD, ovf);
          vn = tmpN[0]; vd = tmpD[0];
          dratMul(this.cN[rOff + j], this.cD[rOff + j], this.valDN[j], this.valDD[j], pN, pD, ovf);
          dratAdd(vdn, vdd, pN[0], pD[0], tmpN, tmpD, ovf);
          vdn = tmpN[0]; vdd = tmpD[0];
        }
      }
      if (ovf[0] != 0) { this.overflowed = true; return false; }
      this.valRN[s] = vn; this.valRD[s] = vd;
      this.valDN[s] = vdn; this.valDD[s] = vdd;

      if (op == DLRA_OP_LE) return this.tightenHi(s, rN[0], rD[0], 0 as i64, 1 as i64, litTag);
      if (op == DLRA_OP_LT) return this.tightenHi(s, rN[0], rD[0], -1 as i64, 1 as i64, litTag);
      if (op == DLRA_OP_GE) return this.tightenLo(s, rN[0], rD[0], 0 as i64, 1 as i64, litTag);
      if (op == DLRA_OP_GT) return this.tightenLo(s, rN[0], rD[0], 1 as i64, 1 as i64, litTag);
      return this.tightenLo(s, rN[0], rD[0], 0 as i64, 1 as i64, litTag) &&
             this.tightenHi(s, rN[0], rD[0], 0 as i64, 1 as i64, litTag);
    }
  }

  assertLinearInt(coeffs: i64*, numVars: i32, op: i32, rhs: i64, litTag: i32): bool {
    unsafe {
      let ones = alloc(((numVars if numVars > 0 else 1) as usize) * 8) as i64*;
      for (let i = 0; i < numVars; i += 1) ones[i] = 1 as i64;
      return this.assertLinearRat(coeffs, ones, numVars, op, rhs, 1 as i64, litTag);
    }
  }

  assertBoundRat(v: i32, op: i32, rhsN: i64, rhsD: i64, litTag: i32): bool {
    if (v < 0 || v >= DLRA_MAX_USER_VARS) return false;
    if (v + 1 > this.userCount) this.userCount = v + 1;
    unsafe {
      let ovf = alloc(4 as usize) as i32*;
      ovf[0] = 0;
      let bN = alloc(8 as usize) as i64*;
      let bD = alloc(8 as usize) as i64*;
      dratNorm(rhsN, rhsD, bN, bD, ovf);
      if (ovf[0] != 0) { this.overflowed = true; return false; }
      if (op == DLRA_OP_LE) return this.tightenHi(v, bN[0], bD[0], 0 as i64, 1 as i64, litTag);
      if (op == DLRA_OP_LT) return this.tightenHi(v, bN[0], bD[0], -1 as i64, 1 as i64, litTag);
      if (op == DLRA_OP_GE) return this.tightenLo(v, bN[0], bD[0], 0 as i64, 1 as i64, litTag);
      if (op == DLRA_OP_GT) return this.tightenLo(v, bN[0], bD[0], 1 as i64, 1 as i64, litTag);
      return this.tightenLo(v, bN[0], bD[0], 0 as i64, 1 as i64, litTag) &&
             this.tightenHi(v, bN[0], bD[0], 0 as i64, 1 as i64, litTag);
    }
  }

  private updateNonBasic(nb: i32, nrn: i64, nrd: i64, ndn: i64, ndd: i64, ovf: i32*): void {
    unsafe {
      let drN = alloc(8 as usize) as i64*;
      let drD = alloc(8 as usize) as i64*;
      let ddN = alloc(8 as usize) as i64*;
      let ddD = alloc(8 as usize) as i64*;
      dratSub(nrn, nrd, this.valRN[nb], this.valRD[nb], drN, drD, ovf);
      dratSub(ndn, ndd, this.valDN[nb], this.valDD[nb], ddN, ddD, ovf);
      this.valRN[nb] = nrn; this.valRD[nb] = nrd;
      this.valDN[nb] = ndn; this.valDD[nb] = ndd;
      let pN = alloc(8 as usize) as i64*;
      let pD = alloc(8 as usize) as i64*;
      let tN = alloc(8 as usize) as i64*;
      let tD = alloc(8 as usize) as i64*;
      for (let r = 0; r < this.rowCount; r += 1) {
        let rOff = r * DLRA_MAX_VARS;
        let cn = this.cN[rOff + nb];
        if (cn != (0 as i64)) {
          let b = this.rowBasic[r];
          let cd = this.cD[rOff + nb];
          dratMul(cn, cd, drN[0], drD[0], pN, pD, ovf);
          dratAdd(this.valRN[b], this.valRD[b], pN[0], pD[0], tN, tD, ovf);
          this.valRN[b] = tN[0]; this.valRD[b] = tD[0];
          dratMul(cn, cd, ddN[0], ddD[0], pN, pD, ovf);
          dratAdd(this.valDN[b], this.valDD[b], pN[0], pD[0], tN, tD, ovf);
          this.valDN[b] = tN[0]; this.valDD[b] = tD[0];
        }
      }
    }
  }

  private pivot(pRow: i32, nb: i32, ovf: i32*): void {
    unsafe {
      let b = this.rowBasic[pRow];
      let prOff = pRow * DLRA_MAX_VARS;
      let an = this.cN[prOff + nb];
      let ad = this.cD[prOff + nb];
      let negInvN = alloc(8 as usize) as i64*;
      let negInvD = alloc(8 as usize) as i64*;
      dratDiv(-1 as i64, 1 as i64, an, ad, negInvN, negInvD, ovf);
      let tN = alloc(8 as usize) as i64*;
      let tD = alloc(8 as usize) as i64*;

      for (let j = 0; j < this.totalVars; j += 1) {
        if (j == nb) {
          this.cN[prOff + j] = -1 as i64;
          this.cD[prOff + j] = 1 as i64;
        } else if (this.cN[prOff + j] != (0 as i64)) {
          dratMul(this.cN[prOff + j], this.cD[prOff + j], negInvN[0], negInvD[0], tN, tD, ovf);
          this.cN[prOff + j] = tN[0];
          this.cD[prOff + j] = tD[0];
        }
      }
      if (ovf[0] != 0) return;
      this.rowBasic[pRow] = nb;
      this.isBasic[b] = 0 as u8;
      this.isBasic[nb] = 1 as u8;

      let pN = alloc(8 as usize) as i64*;
      let pD = alloc(8 as usize) as i64*;
      for (let r = 0; r < this.rowCount; r += 1) {
        if (r == pRow) continue;
        let rOff = r * DLRA_MAX_VARS;
        let fn = this.cN[rOff + nb];
        if (fn == (0 as i64)) continue;
        let fd = this.cD[rOff + nb];
        this.cN[rOff + nb] = 0 as i64;
        this.cD[rOff + nb] = 1 as i64;
        for (let j = 0; j < this.totalVars; j += 1) {
          if (j != nb && this.cN[prOff + j] != (0 as i64)) {
            dratMul(fn, fd, this.cN[prOff + j], this.cD[prOff + j], pN, pD, ovf);
            dratAdd(this.cN[rOff + j], this.cD[rOff + j], pN[0], pD[0], tN, tD, ovf);
            this.cN[rOff + j] = tN[0];
            this.cD[rOff + j] = tD[0];
          }
        }
        if (ovf[0] != 0) return;
      }
    }
  }

  // Run Dutertre-de Moura Simplex with Bland's anti-cycling rule.
  check(maxPivots: i32): i32 {
    if (this.unsat) return DLRA_UNSAT;
    if (this.overflowed) return DLRA_UNKNOWN;
    unsafe {
      let ovf = alloc(4 as usize) as i32*;
      ovf[0] = 0;

      // Clamp non-basic vars into bounds
      for (let v = 0; v < this.totalVars; v += 1) {
        if (this.isBasic[v] != (0 as u8)) continue;
        if (this.hasLo[v] != (0 as u8) && ddeltaCmp(this.valRN[v], this.valRD[v], this.valDN[v], this.valDD[v], this.loRN[v], this.loRD[v], this.loDN[v], this.loDD[v], ovf) < 0) {
          this.updateNonBasic(v, this.loRN[v], this.loRD[v], this.loDN[v], this.loDD[v], ovf);
        } else if (this.hasHi[v] != (0 as u8) && ddeltaCmp(this.valRN[v], this.valRD[v], this.valDN[v], this.valDD[v], this.hiRN[v], this.hiRD[v], this.hiDN[v], this.hiDD[v], ovf) > 0) {
          this.updateNonBasic(v, this.hiRN[v], this.hiRD[v], this.hiDN[v], this.hiDD[v], ovf);
        }
        if (ovf[0] != 0) { this.overflowed = true; return DLRA_UNKNOWN; }
      }

      let pivots = 0;
      while (pivots < maxPivots) {
        // Bland's rule: pick smallest-index violated basic variable
        let violRow = -1;
        let violLow = false;
        let bestBasic = DLRA_MAX_VARS + 1;
        for (let r = 0; r < this.rowCount; r += 1) {
          let b = this.rowBasic[r];
          if (this.hasLo[b] != (0 as u8) && ddeltaCmp(this.valRN[b], this.valRD[b], this.valDN[b], this.valDD[b], this.loRN[b], this.loRD[b], this.loDN[b], this.loDD[b], ovf) < 0) {
            if (b < bestBasic) { bestBasic = b; violRow = r; violLow = true; }
          } else if (this.hasHi[b] != (0 as u8) && ddeltaCmp(this.valRN[b], this.valRD[b], this.valDN[b], this.valDD[b], this.hiRN[b], this.hiRD[b], this.hiDN[b], this.hiDD[b], ovf) > 0) {
            if (b < bestBasic) { bestBasic = b; violRow = r; violLow = false; }
          }
          if (ovf[0] != 0) { this.overflowed = true; return DLRA_UNKNOWN; }
        }
        if (violRow < 0) return DLRA_SAT;

        // Bland's rule: pick smallest-index eligible non-basic variable
        let rOff = violRow * DLRA_MAX_VARS;
        let b = this.rowBasic[violRow];
        let chosen = -1;
        for (let j = 0; j < this.totalVars; j += 1) {
          if (j == b || this.isBasic[j] != (0 as u8)) continue;
          let cn = this.cN[rOff + j];
          if (cn == (0 as i64)) continue;
          let canInc = this.hasHi[j] == (0 as u8) || ddeltaCmp(this.valRN[j], this.valRD[j], this.valDN[j], this.valDD[j], this.hiRN[j], this.hiRD[j], this.hiDN[j], this.hiDD[j], ovf) < 0;
          let canDec = this.hasLo[j] == (0 as u8) || ddeltaCmp(this.valRN[j], this.valRD[j], this.valDN[j], this.valDD[j], this.loRN[j], this.loRD[j], this.loDN[j], this.loDD[j], ovf) > 0;
          if (ovf[0] != 0) { this.overflowed = true; return DLRA_UNKNOWN; }
          if (violLow) {
            if ((cn > (0 as i64) && canInc) || (cn < (0 as i64) && canDec)) { chosen = j; break; }
          } else {
            if ((cn < (0 as i64) && canInc) || (cn > (0 as i64) && canDec)) { chosen = j; break; }
          }
        }
        if (chosen < 0) {
          this.unsat = true;
          this.conflictKind = DLC_ROW;
          this.conflictRow = violRow;
          this.conflictLow = violLow;
          return DLRA_UNSAT;
        }

        let tRN = this.loRN[b] if violLow else this.hiRN[b];
        let tRD = this.loRD[b] if violLow else this.hiRD[b];
        let tDN = this.loDN[b] if violLow else this.hiDN[b];
        let tDD = this.loDD[b] if violLow else this.hiDD[b];
        let diffRN = alloc(8 as usize) as i64*; let diffRD = alloc(8 as usize) as i64*;
        let diffDN = alloc(8 as usize) as i64*; let diffDD = alloc(8 as usize) as i64*;
        dratSub(tRN, tRD, this.valRN[b], this.valRD[b], diffRN, diffRD, ovf);
        dratSub(tDN, tDD, this.valDN[b], this.valDD[b], diffDN, diffDD, ovf);
        let sRN = alloc(8 as usize) as i64*; let sRD = alloc(8 as usize) as i64*;
        let sDN = alloc(8 as usize) as i64*; let sDD = alloc(8 as usize) as i64*;
        dratDiv(diffRN[0], diffRD[0], this.cN[rOff + chosen], this.cD[rOff + chosen], sRN, sRD, ovf);
        dratDiv(diffDN[0], diffDD[0], this.cN[rOff + chosen], this.cD[rOff + chosen], sDN, sDD, ovf);
        let nrN = alloc(8 as usize) as i64*; let nrD = alloc(8 as usize) as i64*;
        let ndN = alloc(8 as usize) as i64*; let ndD = alloc(8 as usize) as i64*;
        dratAdd(this.valRN[chosen], this.valRD[chosen], sRN[0], sRD[0], nrN, nrD, ovf);
        dratAdd(this.valDN[chosen], this.valDD[chosen], sDN[0], sDD[0], ndN, ndD, ovf);
        this.updateNonBasic(chosen, nrN[0], nrD[0], ndN[0], ndD[0], ovf);
        this.pivot(violRow, chosen, ovf);
        if (ovf[0] != 0) { this.overflowed = true; return DLRA_UNKNOWN; }
        pivots += 1;
      }
    }
    return DLRA_UNKNOWN;
  }

  getModelRat(v: i32, outRN: i64*, outRD: i64*, outDN: i64*, outDD: i64*): bool {
    if (v < 0 || v >= this.totalVars) return false;
    unsafe {
      outRN[0] = this.valRN[v];
      outRD[0] = this.valRD[v];
      outDN[0] = this.valDN[v];
      outDD[0] = this.valDD[v];
    }
    return true;
  }

  getModelF64(v: i32): f64 {
    if (v < 0 || v >= this.totalVars) return 0.0;
    unsafe {
      let r = (this.valRN[v] as f64) / (this.valRD[v] as f64);
      let d = (this.valDN[v] as f64) / (this.valDD[v] as f64);
      // Use a small concrete positive epsilon when delta != 0
      return r + d * 1.0e-6;
    }
  }

  // Exact integer-cleared Farkas witness supporting weak AND strict inequalities.
  extractFarkasWitness(): DeltaFarkasWitness? {
    if (!this.unsat) return null;
    unsafe {
      let ovf = alloc(4 as usize) as i32*;
      ovf[0] = 0;
      if (this.conflictKind == DLC_BOUND) {
        let v = this.conflictVar;
        if (v < 0 || this.hasLo[v] == (0 as u8) || this.hasHi[v] == (0 as u8)) return null;
        let common = dlcmI64(this.loRD[v], this.hiRD[v], ovf);
        if (ovf[0] != 0 || common <= (0 as i64)) return null;
        let coeffs = alloc(16 as usize) as i64*;
        let rhs = alloc(16 as usize) as i64*;
        let strict = alloc(2 as usize) as u8*;
        let weights = alloc(16 as usize) as i64*;
        let tags = alloc(8 as usize) as i32*;
        // Row 0: common * x_v <= hiRN * (common / hiRD)
        coeffs[0] = common;
        rhs[0] = dmulI64(this.hiRN[v], common / this.hiRD[v], ovf);
        strict[0] = (1 as u8) if this.hiDN[v] < (0 as i64) else (0 as u8);
        weights[0] = 1 as i64;
        tags[0] = this.hiTag[v];
        // Row 1: -common * x_v <= -loRN * (common / loRD)
        coeffs[1] = -common;
        rhs[1] = -dmulI64(this.loRN[v], common / this.loRD[v], ovf);
        strict[1] = (1 as u8) if this.loDN[v] > (0 as i64) else (0 as u8);
        weights[1] = 1 as i64;
        tags[1] = this.loTag[v];
        if (ovf[0] != 0) return null;
        let w = new DeltaFarkasWitness(1, 2, coeffs, rhs, strict, weights, tags);
        if (verifyDeltaFarkasWitness(w)) return w;
        return null;
      }
      if (this.conflictKind == DLC_CONST) {
        let coeffs = alloc(8 as usize) as i64*;
        let rhs = alloc(8 as usize) as i64*;
        let strict = alloc(1 as usize) as u8*;
        let weights = alloc(8 as usize) as i64*;
        let tags = alloc(4 as usize) as i32*;
        coeffs[0] = 0 as i64;
        rhs[0] = -1 as i64;
        strict[0] = 0 as u8;
        weights[0] = 1 as i64;
        tags[0] = this.conflictTag;
        let w = new DeltaFarkasWitness(1, 1, coeffs, rhs, strict, weights, tags);
        if (verifyDeltaFarkasWitness(w)) return w;
        return null;
      }
      if (this.conflictKind == DLC_ROW) {
        let r = this.conflictRow;
        if (r < 0 || r >= this.rowCount) return null;
        let b = this.rowBasic[r];
        let rOff = r * DLRA_MAX_VARS;
        let activeCols = alloc((DLRA_MAX_VARS as usize) * 4) as i32*;
        activeCols[0] = b;
        let nv = 1;
        let commonDen: i64 = 1 as i64;
        for (let j = 0; j < this.totalVars; j += 1) {
          if (j != b && this.cN[rOff + j] != (0 as i64)) {
            activeCols[nv] = j;
            nv += 1;
            commonDen = dlcmI64(commonDen, this.cD[rOff + j], ovf);
          }
        }
        // Also clear bound denominators
        if (this.conflictLow) {
          if (this.hasLo[b] == (0 as u8)) return null;
          commonDen = dlcmI64(commonDen, this.loRD[b], ovf);
        } else {
          if (this.hasHi[b] == (0 as u8)) return null;
          commonDen = dlcmI64(commonDen, this.hiRD[b], ovf);
        }
        for (let k = 1; k < nv; k += 1) {
          let col = activeCols[k];
          let ci = this.cN[rOff + col] * (commonDen / this.cD[rOff + col]);
          let needHi = (this.conflictLow && ci > (0 as i64)) || (!this.conflictLow && ci < (0 as i64));
          if (needHi) {
            if (this.hasHi[col] == (0 as u8)) return null;
            commonDen = dlcmI64(commonDen, this.hiRD[col], ovf);
          } else {
            if (this.hasLo[col] == (0 as u8)) return null;
            commonDen = dlcmI64(commonDen, this.loRD[col], ovf);
          }
        }
        if (ovf[0] != 0 || commonDen <= (0 as i64) || commonDen > (100000 as i64)) return null;

        let termCount = nv + 1;
        let coeffs = alloc(((termCount * nv) as usize) * 8) as i64*;
        let rhs = alloc((termCount as usize) * 8) as i64*;
        let strict = alloc(termCount as usize) as u8*;
        let weights = alloc((termCount as usize) * 8) as i64*;
        let tags = alloc((termCount as usize) * 4) as i32*;
        for (let z = 0; z < termCount * nv; z += 1) coeffs[z] = 0 as i64;
        for (let z = 0; z < termCount; z += 1) { strict[z] = 0 as u8; tags[z] = 0; }

        // Row 0 encodes the equality row scaled by commonDen (with sign chosen so b cancels row 1)
        // Row 0 weight = commonDen, Row 1 weight = commonDen, Row k+1 weight = |ci_k|.
        if (this.conflictLow) {
          coeffs[0] = commonDen;
          coeffs[nv] = -commonDen;
          rhs[1] = -dmulI64(this.loRN[b], commonDen / this.loRD[b], ovf);
          strict[1] = (1 as u8) if this.loDN[b] > (0 as i64) else (0 as u8);
          tags[1] = this.loTag[b];
        } else {
          coeffs[0] = -commonDen;
          coeffs[nv] = commonDen;
          rhs[1] = dmulI64(this.hiRN[b], commonDen / this.hiRD[b], ovf);
          strict[1] = (1 as u8) if this.hiDN[b] < (0 as i64) else (0 as u8);
          tags[1] = this.hiTag[b];
        }
        rhs[0] = 0 as i64;
        weights[0] = commonDen;
        weights[1] = commonDen;

        for (let k = 1; k < nv; k += 1) {
          let col = activeCols[k];
          let ci = dmulI64(this.cN[rOff + col], commonDen / this.cD[rOff + col], ovf);
          coeffs[k] = -ci if this.conflictLow else ci;
          let tIdx = k + 1;
          let needHi = (this.conflictLow && ci > (0 as i64)) || (!this.conflictLow && ci < (0 as i64));
          let wAbs = absI64(ci);
          if (needHi) {
            coeffs[tIdx * nv + k] = commonDen;
            rhs[tIdx] = dmulI64(this.hiRN[col], commonDen / this.hiRD[col], ovf);
            strict[tIdx] = (1 as u8) if this.hiDN[col] < (0 as i64) else (0 as u8);
            tags[tIdx] = this.hiTag[col];
          } else {
            coeffs[tIdx * nv + k] = -commonDen;
            rhs[tIdx] = -dmulI64(this.loRN[col], commonDen / this.loRD[col], ovf);
            strict[tIdx] = (1 as u8) if this.loDN[col] > (0 as i64) else (0 as u8);
            tags[tIdx] = this.loTag[col];
          }
          weights[tIdx] = wAbs;
        }
        if (ovf[0] != 0) return null;
        let w = new DeltaFarkasWitness(nv, termCount, coeffs, rhs, strict, weights, tags);
        if (verifyDeltaFarkasWitness(w)) return w;
      }
    }
    return null;
  }

  // Convert weak integer-cleared conflict into cert.ms's LraCertData if applicable.
  extractLraIntCert(): LraCertData? {
    let w = this.extractFarkasWitness();
    if (w == null) return null;
    if (w.rhsSum >= (0 as i64)) return null; // strict-only tie cannot be represented as weak LraCertData
    unsafe {
      let c32 = alloc(((w.termCount * w.numVars) as usize) * 4) as i32*;
      let r32 = alloc((w.termCount as usize) * 4) as i32*;
      let w32 = alloc((w.termCount as usize) * 4) as i32*;
      for (let i = 0; i < w.termCount * w.numVars; i += 1) c32[i] = w.coeffs[i] as i32;
      for (let i = 0; i < w.termCount; i += 1) {
        r32[i] = w.rhs[i] as i32;
        w32[i] = w.weights[i] as i32;
      }
      let cert = new LraCertData(w.numVars, w.termCount, c32, r32, w32);
      if (verifyLraIntFarkasCert(cert)) return cert;
    }
    return null;
  }

  // Extract distinct non-zero literal tags participating in the current conflict.
  conflictLitTags(outTags: i32*, maxTags: i32): i32 {
    if (!this.unsat || maxTags <= 0) return 0;
    let count = 0;
    let w = this.extractFarkasWitness();
    if (w != null) {
      unsafe {
        for (let t = 0; t < w.termCount; t += 1) {
          let tag = w.litTags[t];
          if (tag == 0) continue;
          let dup = false;
          for (let j = 0; j < count; j += 1) {
            if (outTags[j] == tag) { dup = true; break; }
          }
          if (!dup && count < maxTags) {
            outTags[count] = tag;
            count += 1;
          }
        }
      }
      if (count > 0) return count;
    }
    // Conservative fallback: collect all active bound tags
    unsafe {
      for (let v = 0; v < this.totalVars; v += 1) {
        if (this.hasLo[v] != (0 as u8) && this.loTag[v] != 0) {
          let tag = this.loTag[v];
          let dup = false;
          for (let j = 0; j < count; j += 1) { if (outTags[j] == tag) { dup = true; break; } }
          if (!dup && count < maxTags) { outTags[count] = tag; count += 1; }
        }
        if (this.hasHi[v] != (0 as u8) && this.hiTag[v] != 0) {
          let tag = this.hiTag[v];
          let dup = false;
          for (let j = 0; j < count; j += 1) { if (outTags[j] == tag) { dup = true; break; } }
          if (!dup && count < maxTags) { outTags[count] = tag; count += 1; }
        }
      }
    }
    return count;
  }
}

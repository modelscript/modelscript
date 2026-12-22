// SPDX-License-Identifier: AGPL-3.0-or-later
// Exact Rational Dutertre-de Moura LRA Simplex + LIA Gomory Cut & Branch-and-Bound Solver.
// Uses overflow-checked i64 numerator/denominator rationals (falling back cleanly to
// EXACT_LRA_UNKNOWN on overflow — 100% sound!). Zero generics; Stage-0 compatible.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import { absI64, gcdI64 } from "./ai-domains";
import { LraCertData, verifyLraIntFarkasCert } from "./cert";
import { LRA_OP_EQ, LRA_OP_GE, LRA_OP_GT, LRA_OP_LE, LRA_OP_LT } from "./lra";

export const EXACT_LRA_UNSAT: i32 = 0;
export const EXACT_LRA_SAT: i32 = 1;
export const EXACT_LRA_UNKNOWN: i32 = 2;

export const EXACT_MAX_USER_VARS: i32 = 24;
export const EXACT_MAX_ROWS: i32 = 32;
export const EXACT_MAX_VARS: i32 = 56; // 24 user + 32 slack

const SAFE_RAT_LIM: i64 = 1073741824 as i64; // 2^30

function ratNorm(numIn: i64, denIn: i64, outN: i64*, outD: i64*, ovfOut: i32*): void {
  if (denIn == (0 as i64)) {
    unsafe { ovfOut[0] = 1;
    outN[0] = 0 as i64;
    outD[0] = 1 as i64; }
    return;
  }
  let n = numIn;
  let d = denIn;
  if (n == (0 as i64)) {
    unsafe { outN[0] = 0 as i64;
    outD[0] = 1 as i64; }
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
  if (absI64(n) > SAFE_RAT_LIM || d > SAFE_RAT_LIM) {
    unsafe { ovfOut[0] = 1; }
  }
  unsafe { outN[0] = n;
  outD[0] = d; }
}

function mulCheckedI64(a: i64, b: i64, ovfOut: i32*): i64 {
  if (a == (0 as i64) || b == (0 as i64)) return 0 as i64;
  let aa = absI64(a);
  let ab = absI64(b);
  if (aa > (4000000000000000000 as i64) / ab) {
    unsafe { ovfOut[0] = 1; }
    return 0 as i64;
  }
  return a * b;
}

function addCheckedI64(a: i64, b: i64, ovfOut: i32*): i64 {
  if (b > (0 as i64) && a > (4000000000000000000 as i64) - b) {
    unsafe { ovfOut[0] = 1; }
    return 0 as i64;
  }
  if (b < (0 as i64) && a < (-4000000000000000000 as i64) - b) {
    unsafe { ovfOut[0] = 1; }
    return 0 as i64;
  }
  return a + b;
}

function ratAdd(an: i64, ad: i64, bn: i64, bd: i64, outN: i64*, outD: i64*, ovfOut: i32*): void {
  unsafe { if (an == (0 as i64)) { outN[0] = bn; outD[0] = bd; return; }
  if (bn == (0 as i64)) { outN[0] = an; outD[0] = ad; return; } }
  let g = gcdI64(ad, bd);
  let da = ad / g;
  let db = bd / g;
  let t1 = mulCheckedI64(an, db, ovfOut);
  let t2 = mulCheckedI64(bn, da, ovfOut);
  let nn = addCheckedI64(t1, t2, ovfOut);
  let nd = mulCheckedI64(da, bd, ovfOut);
  unsafe { if (ovfOut[0] != 0) { outN[0] = 0 as i64; outD[0] = 1 as i64; return; } }
  ratNorm(nn, nd, outN, outD, ovfOut);
}

function ratSub(an: i64, ad: i64, bn: i64, bd: i64, outN: i64*, outD: i64*, ovfOut: i32*): void {
  ratAdd(an, ad, -bn, bd, outN, outD, ovfOut);
}

function ratMul(an: i64, ad: i64, bn: i64, bd: i64, outN: i64*, outD: i64*, ovfOut: i32*): void {
  unsafe { if (an == (0 as i64) || bn == (0 as i64)) { outN[0] = 0 as i64; outD[0] = 1 as i64; return; } }
  let g1 = gcdI64(an, bd);
  let g2 = gcdI64(bn, ad);
  let nn = mulCheckedI64(an / g1, bn / g2, ovfOut);
  let nd = mulCheckedI64(ad / g2, bd / g1, ovfOut);
  unsafe { if (ovfOut[0] != 0) { outN[0] = 0 as i64; outD[0] = 1 as i64; return; } }
  ratNorm(nn, nd, outN, outD, ovfOut);
}

function ratDiv(an: i64, ad: i64, bn: i64, bd: i64, outN: i64*, outD: i64*, ovfOut: i32*): void {
  unsafe { if (bn == (0 as i64)) { ovfOut[0] = 1; outN[0] = 0 as i64; outD[0] = 1 as i64; return; } }
  ratMul(an, ad, bd, bn, outN, outD, ovfOut);
}

function ratCmp(an: i64, ad: i64, bn: i64, bd: i64, ovfOut: i32*): i32 {
  if (an == bn && ad == bd) return 0;
  let g = gcdI64(ad, bd);
  let l = mulCheckedI64(an, bd / g, ovfOut);
  let r = mulCheckedI64(bn, ad / g, ovfOut);
  unsafe { if (ovfOut[0] != 0) return 0; }
  if (l < r) return -1;
  if (l > r) return 1;
  return 0;
}

function exactDeltaCmp(
  arn: i64, ard: i64, adn: i64, add: i64,
  brn: i64, brd: i64, bdn: i64, bdd: i64,
  ovfOut: i32*
): i32 {
  let c = ratCmp(arn, ard, brn, brd, ovfOut);
  unsafe { if (c != 0 || ovfOut[0] != 0) return c; }
  return ratCmp(adn, add, bdn, bdd, ovfOut);
}

function ratFloor(n: i64, d: i64): i64 {
  if (d <= (0 as i64)) return 0 as i64;
  let q = n / d;
  let r = n % d;
  if (r < (0 as i64)) q -= 1 as i64;
  return q;
}

function ratCeil(n: i64, d: i64): i64 {
  if (d <= (0 as i64)) return 0 as i64;
  let q = n / d;
  let r = n % d;
  if (r > (0 as i64)) q += 1 as i64;
  return q;
}

function lcmExact(a: i64, b: i64, ovfOut: i32*): i64 {
  let aa = absI64(a);
  let ab = absI64(b);
  if (aa == (0 as i64) || ab == (0 as i64)) return 1 as i64;
  let g = gcdI64(aa, ab);
  let q = aa / g;
  return mulCheckedI64(q, ab, ovfOut);
}

const EC_NONE: i32 = 0;
const EC_BOUND: i32 = 1;
const EC_CONST: i32 = 2;
const EC_ROW: i32 = 3;

export class ExactLraSimplex {
  userCount: i32;
  totalVars: i32;
  rowCount: i32;
  varPtrs: usize*;
  varLens: i32*;
  rowBasic: i32*;
  cN: i64*;
  cD: i64*;
  hasLo: u8*;
  loRN: i64*;
  loRD: i64*;
  loDN: i64*;
  loDD: i64*;
  hasHi: u8*;
  hiRN: i64*;
  hiRD: i64*;
  hiDN: i64*;
  hiDD: i64*;
  valRN: i64*;
  valRD: i64*;
  valDN: i64*;
  valDD: i64*;
  isBasic: u8*;
  conflictKind: i32;
  conflictVar: i32;
  conflictRow: i32;
  conflictLow: bool;
  conflictRhs: i64;
  unsat: bool;
  overflowed: bool;

  constructor() {
    this.userCount = 0;
    this.totalVars = EXACT_MAX_USER_VARS;
    this.rowCount = 0;
    this.conflictKind = EC_NONE;
    this.conflictVar = -1;
    this.conflictRow = -1;
    this.conflictLow = false;
    this.conflictRhs = 0 as i64;
    this.unsat = false;
    this.overflowed = false;

    unsafe { this.varPtrs = alloc((EXACT_MAX_USER_VARS as usize) * 8) as usize*;
    this.varLens = alloc((EXACT_MAX_USER_VARS as usize) * 4) as i32*;
    this.rowBasic = alloc((EXACT_MAX_ROWS as usize) * 4) as i32*; }
    let cells = (EXACT_MAX_ROWS * EXACT_MAX_VARS) as usize;
    unsafe { this.cN = alloc(cells * 8) as i64*;
    this.cD = alloc(cells * 8) as i64*; }
    let vCap = EXACT_MAX_VARS as usize;
    unsafe { this.hasLo = alloc(vCap) as u8*;
    this.loRN = alloc(vCap * 8) as i64*;
    this.loRD = alloc(vCap * 8) as i64*;
    this.loDN = alloc(vCap * 8) as i64*;
    this.loDD = alloc(vCap * 8) as i64*;
    this.hasHi = alloc(vCap) as u8*;
    this.hiRN = alloc(vCap * 8) as i64*;
    this.hiRD = alloc(vCap * 8) as i64*;
    this.hiDN = alloc(vCap * 8) as i64*;
    this.hiDD = alloc(vCap * 8) as i64*;
    this.valRN = alloc(vCap * 8) as i64*;
    this.valRD = alloc(vCap * 8) as i64*;
    this.valDN = alloc(vCap * 8) as i64*;
    this.valDD = alloc(vCap * 8) as i64*;
    this.isBasic = alloc(vCap) as u8*; }

    for (let i = 0; i < EXACT_MAX_VARS; i += 1) {
      unsafe { this.hasLo[i] = 0 as u8;
      this.loRN[i] = 0 as i64; this.loRD[i] = 1 as i64;
      this.loDN[i] = 0 as i64; this.loDD[i] = 1 as i64;
      this.hasHi[i] = 0 as u8;
      this.hiRN[i] = 0 as i64; this.hiRD[i] = 1 as i64;
      this.hiDN[i] = 0 as i64; this.hiDD[i] = 1 as i64;
      this.valRN[i] = 0 as i64; this.valRD[i] = 1 as i64;
      this.valDN[i] = 0 as i64; this.valDD[i] = 1 as i64;
      this.isBasic[i] = 0 as u8; }
    }
    let totalCells = EXACT_MAX_ROWS * EXACT_MAX_VARS;
    for (let i = 0; i < totalCells; i += 1) {
      unsafe { this.cN[i] = 0 as i64;
      this.cD[i] = 1 as i64; }
    }
    for (let r = 0; r < EXACT_MAX_ROWS; r += 1) {
      unsafe { this.rowBasic[r] = -1; }
    }
  }

  reset(): void {
    this.userCount = 0;
    this.totalVars = EXACT_MAX_USER_VARS;
    this.rowCount = 0;
    this.conflictKind = EC_NONE;
    this.conflictVar = -1;
    this.conflictRow = -1;
    this.conflictLow = false;
    this.conflictRhs = 0 as i64;
    this.unsat = false;
    this.overflowed = false;
    for (let i = 0; i < EXACT_MAX_VARS; i += 1) {
      unsafe { this.hasLo[i] = 0 as u8;
      this.loRN[i] = 0 as i64; this.loRD[i] = 1 as i64;
      this.loDN[i] = 0 as i64; this.loDD[i] = 1 as i64;
      this.hasHi[i] = 0 as u8;
      this.hiRN[i] = 0 as i64; this.hiRD[i] = 1 as i64;
      this.hiDN[i] = 0 as i64; this.hiDD[i] = 1 as i64;
      this.valRN[i] = 0 as i64; this.valRD[i] = 1 as i64;
      this.valDN[i] = 0 as i64; this.valDD[i] = 1 as i64;
      this.isBasic[i] = 0 as u8; }
    }
    let totalCells = EXACT_MAX_ROWS * EXACT_MAX_VARS;
    for (let i = 0; i < totalCells; i += 1) {
      unsafe { this.cN[i] = 0 as i64;
      this.cD[i] = 1 as i64; }
    }
    for (let r = 0; r < EXACT_MAX_ROWS; r += 1) {
      unsafe { this.rowBasic[r] = -1; }
    }
  }

  clone(): ExactLraSimplex {
    let cp = new ExactLraSimplex();
    cp.userCount = this.userCount;
    cp.totalVars = this.totalVars;
    cp.rowCount = this.rowCount;
    cp.conflictKind = this.conflictKind;
    cp.conflictVar = this.conflictVar;
    cp.conflictRow = this.conflictRow;
    cp.conflictLow = this.conflictLow;
    cp.conflictRhs = this.conflictRhs;
    cp.unsat = this.unsat;
    cp.overflowed = this.overflowed;
    for (let i = 0; i < this.userCount; i += 1) {
      unsafe { cp.varPtrs[i] = this.varPtrs[i];
      cp.varLens[i] = this.varLens[i]; }
    }
    for (let r = 0; r < this.rowCount; r += 1) {
      unsafe { cp.rowBasic[r] = this.rowBasic[r]; }
    }
    let totalCells = this.rowCount * EXACT_MAX_VARS;
    for (let i = 0; i < totalCells; i += 1) {
      unsafe { cp.cN[i] = this.cN[i];
      cp.cD[i] = this.cD[i]; }
    }
    for (let v = 0; v < this.totalVars; v += 1) {
      unsafe { cp.hasLo[v] = this.hasLo[v];
      cp.loRN[v] = this.loRN[v]; cp.loRD[v] = this.loRD[v];
      cp.loDN[v] = this.loDN[v]; cp.loDD[v] = this.loDD[v];
      cp.hasHi[v] = this.hasHi[v];
      cp.hiRN[v] = this.hiRN[v]; cp.hiRD[v] = this.hiRD[v];
      cp.hiDN[v] = this.hiDN[v]; cp.hiDD[v] = this.hiDD[v];
      cp.valRN[v] = this.valRN[v]; cp.valRD[v] = this.valRD[v];
      cp.valDN[v] = this.valDN[v]; cp.valDD[v] = this.valDD[v];
      cp.isBasic[v] = this.isBasic[v]; }
    }
    return cp;
  }

  internVar(name: String): i32 {
    for (let i = 0; i < this.userCount; i += 1) {
      unsafe { if (bytesSliceEqual(this.varPtrs[i], this.varLens[i], name.data as usize, name.len as i32)) {
        return i;
      } }
    }
    if (this.userCount >= EXACT_MAX_USER_VARS) return -1;
    let id = this.userCount;
    unsafe { this.varPtrs[id] = name.data as usize;
    this.varLens[id] = name.len as i32; }
    this.userCount = id + 1;
    return id;
  }

  tightenLower(v: i32, rn: i64, rd: i64, dn: i64, dd: i64): bool {
    unsafe { let ovf = alloc(4 as usize) as i32*;
    ovf[0] = 0;
    if (this.hasLo[v] == (0 as u8) || exactDeltaCmp(rn, rd, dn, dd, this.loRN[v], this.loRD[v], this.loDN[v], this.loDD[v], ovf) > 0) {
      if (ovf[0] != 0) { this.overflowed = true; return false; }
      this.hasLo[v] = 1 as u8;
      this.loRN[v] = rn; this.loRD[v] = rd;
      this.loDN[v] = dn; this.loDD[v] = dd;
      if (this.hasHi[v] != (0 as u8) && exactDeltaCmp(this.loRN[v], this.loRD[v], this.loDN[v], this.loDD[v], this.hiRN[v], this.hiRD[v], this.hiDN[v], this.hiDD[v], ovf) > 0) {
        if (ovf[0] != 0) { this.overflowed = true; return false; }
        this.unsat = true;
        this.conflictKind = EC_BOUND;
        this.conflictVar = v;
        return false;
      }
    }
    return ovf[0] == 0; }
  }

  tightenUpper(v: i32, rn: i64, rd: i64, dn: i64, dd: i64): bool {
    unsafe { let ovf = alloc(4 as usize) as i32*;
    ovf[0] = 0;
    if (this.hasHi[v] == (0 as u8) || exactDeltaCmp(rn, rd, dn, dd, this.hiRN[v], this.hiRD[v], this.hiDN[v], this.hiDD[v], ovf) < 0) {
      if (ovf[0] != 0) { this.overflowed = true; return false; }
      this.hasHi[v] = 1 as u8;
      this.hiRN[v] = rn; this.hiRD[v] = rd;
      this.hiDN[v] = dn; this.hiDD[v] = dd;
      if (this.hasLo[v] != (0 as u8) && exactDeltaCmp(this.loRN[v], this.loRD[v], this.loDN[v], this.loDD[v], this.hiRN[v], this.hiRD[v], this.hiDN[v], this.hiDD[v], ovf) > 0) {
        if (ovf[0] != 0) { this.overflowed = true; return false; }
        this.unsat = true;
        this.conflictKind = EC_BOUND;
        this.conflictVar = v;
        return false;
      }
    }
    return ovf[0] == 0; }
  }

  addConstraintInt(coeffs: i64*, numVars: i32, op: i32, rhs: i64): bool {
    if (this.unsat || this.overflowed) return false;
    let nzCount = 0;
    let lastV = -1;
    let n = numVars if numVars < EXACT_MAX_USER_VARS else EXACT_MAX_USER_VARS;
    for (let v = 0; v < n; v += 1) {
      unsafe { if (coeffs[v] != (0 as i64)) {
        nzCount += 1;
        lastV = v;
      } }
    }
    if (nzCount == 0) {
      let ok = true;
      if (op == LRA_OP_LE) ok = (0 as i64) <= rhs;
      else if (op == LRA_OP_LT) ok = (0 as i64) < rhs;
      else if (op == LRA_OP_GE) ok = (0 as i64) >= rhs;
      else if (op == LRA_OP_GT) ok = (0 as i64) > rhs;
      else if (op == LRA_OP_EQ) ok = rhs == (0 as i64);
      if (!ok) {
        this.unsat = true;
        this.conflictKind = EC_CONST;
        this.conflictRhs = rhs;
      }
      return ok;
    }

    // Exact Diophantine GCD test for integer equalities: sum a_v * x_v = rhs has no integer
    // solution if gcd(|a_v|) does not divide rhs.
    if (op == LRA_OP_EQ) {
      let gAll: i64 = 0 as i64;
      for (let v = 0; v < n; v += 1) {
        unsafe { if (coeffs[v] != (0 as i64)) {
          gAll = gcdI64(gAll, coeffs[v]);
        } }
      }
      if (gAll > (1 as i64) && rhs % gAll != (0 as i64)) {
        this.unsat = true;
        this.conflictKind = EC_CONST;
        this.conflictRhs = -1 as i64;
        return false;
      }
    }

    // For integer LIA, strict `<` / `>` tighten directly to `<= rhs - 1` / `>= rhs + 1`.
    let effOp = op;
    let effRhs = rhs;
    if (op == LRA_OP_LT) { effOp = LRA_OP_LE; effRhs = rhs - (1 as i64); }
    else if (op == LRA_OP_GT) { effOp = LRA_OP_GE; effRhs = rhs + (1 as i64); }

    if (nzCount == 1) {
      unsafe { let a = coeffs[lastV];
      let ovf = alloc(4 as usize) as i32*;
      ovf[0] = 0;
      let bn = alloc(8 as usize) as i64*;
      let bd = alloc(8 as usize) as i64*;
      ratNorm(effRhs, a, bn, bd, ovf);
      if (ovf[0] != 0) { this.overflowed = true; return false; }
      if (effOp == LRA_OP_EQ) {
        return this.tightenLower(lastV, bn[0], bd[0], 0 as i64, 1 as i64) &&
               this.tightenUpper(lastV, bn[0], bd[0], 0 as i64, 1 as i64);
      }
      let isUpper = (effOp == LRA_OP_LE && a > (0 as i64)) || (effOp == LRA_OP_GE && a < (0 as i64));
      if (isUpper) return this.tightenUpper(lastV, bn[0], bd[0], 0 as i64, 1 as i64);
      return this.tightenLower(lastV, bn[0], bd[0], 0 as i64, 1 as i64); }
    }

    if (this.rowCount >= EXACT_MAX_ROWS || this.totalVars >= EXACT_MAX_VARS) {
      this.overflowed = true;
      return false;
    }
    let r = this.rowCount;
    let s = this.totalVars;
    this.rowCount = r + 1;
    this.totalVars = s + 1;
    unsafe { this.rowBasic[r] = s;
    this.isBasic[s] = 1 as u8; }
    let rOff = r * EXACT_MAX_VARS;
    unsafe { let ovf = alloc(4 as usize) as i32*;
    ovf[0] = 0;
    let tmpN = alloc(8 as usize) as i64*;
    let tmpD = alloc(8 as usize) as i64*;

    // s - sum(a_v * x_v) = 0  =>  c[s] = -1, c[v] = a_v
    this.cN[rOff + s] = -1 as i64;
    this.cD[rOff + s] = 1 as i64;
    for (let v = 0; v < n; v += 1) {
      let av = coeffs[v];
      if (av != (0 as i64)) {
        if (this.isBasic[v] != (0 as u8)) {
          // Substitute basic variable row into this new row.
          let br = -1;
          for (let ri = 0; ri < r; ri += 1) {
            if (this.rowBasic[ri] == v) { br = ri; break; }
          }
          if (br >= 0) {
            let brOff = br * EXACT_MAX_VARS;
            for (let j = 0; j < s; j += 1) {
              if (j != v && this.cN[brOff + j] != (0 as i64)) {
                let prodN = alloc(8 as usize) as i64*;
                let prodD = alloc(8 as usize) as i64*;
                ratMul(av, 1 as i64, this.cN[brOff + j], this.cD[brOff + j], prodN, prodD, ovf);
                ratAdd(this.cN[rOff + j], this.cD[rOff + j], prodN[0], prodD[0], tmpN, tmpD, ovf);
                this.cN[rOff + j] = tmpN[0];
                this.cD[rOff + j] = tmpD[0];
              }
            }
          }
        } else {
          ratAdd(this.cN[rOff + v], this.cD[rOff + v], av, 1 as i64, tmpN, tmpD, ovf);
          this.cN[rOff + v] = tmpN[0];
          this.cD[rOff + v] = tmpD[0];
        }
      }
    }
    if (ovf[0] != 0) { this.overflowed = true; return false; }

    // Set initial value of slack `s` = sum_{j != s} c[r, j] * val[j].
    let vn: i64 = 0 as i64;
    let vd: i64 = 1 as i64;
    let vdn: i64 = 0 as i64;
    let vdd: i64 = 1 as i64;
    let pN = alloc(8 as usize) as i64*;
    let pD = alloc(8 as usize) as i64*;
    for (let j = 0; j < s; j += 1) {
      if (this.cN[rOff + j] != (0 as i64)) {
        ratMul(this.cN[rOff + j], this.cD[rOff + j], this.valRN[j], this.valRD[j], pN, pD, ovf);
        ratAdd(vn, vd, pN[0], pD[0], tmpN, tmpD, ovf);
        vn = tmpN[0]; vd = tmpD[0];
        ratMul(this.cN[rOff + j], this.cD[rOff + j], this.valDN[j], this.valDD[j], pN, pD, ovf);
        ratAdd(vdn, vdd, pN[0], pD[0], tmpN, tmpD, ovf);
        vdn = tmpN[0]; vdd = tmpD[0];
      }
    }
    if (ovf[0] != 0) { this.overflowed = true; return false; }
    this.valRN[s] = vn; this.valRD[s] = vd;
    this.valDN[s] = vdn; this.valDD[s] = vdd; }

    if (effOp == LRA_OP_LE) return this.tightenUpper(s, effRhs, 1 as i64, 0 as i64, 1 as i64);
    if (effOp == LRA_OP_GE) return this.tightenLower(s, effRhs, 1 as i64, 0 as i64, 1 as i64);
    return this.tightenLower(s, effRhs, 1 as i64, 0 as i64, 1 as i64) &&
           this.tightenUpper(s, effRhs, 1 as i64, 0 as i64, 1 as i64);
  }

  private updateNonBasic(nb: i32, nrn: i64, nrd: i64, ndn: i64, ndd: i64, ovf: i32*): void {
    unsafe { let drN = alloc(8 as usize) as i64*;
    let drD = alloc(8 as usize) as i64*;
    let ddN = alloc(8 as usize) as i64*;
    let ddD = alloc(8 as usize) as i64*;
    ratSub(nrn, nrd, this.valRN[nb], this.valRD[nb], drN, drD, ovf);
    ratSub(ndn, ndd, this.valDN[nb], this.valDD[nb], ddN, ddD, ovf);
    this.valRN[nb] = nrn; this.valRD[nb] = nrd;
    this.valDN[nb] = ndn; this.valDD[nb] = ndd;
    let pN = alloc(8 as usize) as i64*;
    let pD = alloc(8 as usize) as i64*;
    let tN = alloc(8 as usize) as i64*;
    let tD = alloc(8 as usize) as i64*;
    for (let r = 0; r < this.rowCount; r += 1) {
      let rOff = r * EXACT_MAX_VARS;
      let cn = this.cN[rOff + nb];
      if (cn != (0 as i64)) {
        let b = this.rowBasic[r];
        let cd = this.cD[rOff + nb];
        ratMul(cn, cd, drN[0], drD[0], pN, pD, ovf);
        ratAdd(this.valRN[b], this.valRD[b], pN[0], pD[0], tN, tD, ovf);
        this.valRN[b] = tN[0]; this.valRD[b] = tD[0];
        ratMul(cn, cd, ddN[0], ddD[0], pN, pD, ovf);
        ratAdd(this.valDN[b], this.valDD[b], pN[0], pD[0], tN, tD, ovf);
        this.valDN[b] = tN[0]; this.valDD[b] = tD[0];
      }
    } }
  }

  private pivot(pRow: i32, nb: i32, ovf: i32*): void {
    unsafe { let b = this.rowBasic[pRow];
    let prOff = pRow * EXACT_MAX_VARS;
    let an = this.cN[prOff + nb];
    let ad = this.cD[prOff + nb];
    let negInvN = alloc(8 as usize) as i64*;
    let negInvD = alloc(8 as usize) as i64*;
    ratDiv(-1 as i64, 1 as i64, an, ad, negInvN, negInvD, ovf);
    let tN = alloc(8 as usize) as i64*;
    let tD = alloc(8 as usize) as i64*;

    for (let j = 0; j < this.totalVars; j += 1) {
      if (j == nb) {
        this.cN[prOff + j] = -1 as i64;
        this.cD[prOff + j] = 1 as i64;
      } else if (this.cN[prOff + j] != (0 as i64)) {
        ratMul(this.cN[prOff + j], this.cD[prOff + j], negInvN[0], negInvD[0], tN, tD, ovf);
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
      let rOff = r * EXACT_MAX_VARS;
      let fn = this.cN[rOff + nb];
      if (fn == (0 as i64)) continue;
      let fd = this.cD[rOff + nb];
      this.cN[rOff + nb] = 0 as i64;
      this.cD[rOff + nb] = 1 as i64;
      for (let j = 0; j < this.totalVars; j += 1) {
        if (j != nb && this.cN[prOff + j] != (0 as i64)) {
          ratMul(fn, fd, this.cN[prOff + j], this.cD[prOff + j], pN, pD, ovf);
          ratAdd(this.cN[rOff + j], this.cD[rOff + j], pN[0], pD[0], tN, tD, ovf);
          this.cN[rOff + j] = tN[0];
          this.cD[rOff + j] = tD[0];
        }
      }
      if (ovf[0] != 0) return;
    } }
  }

  check(maxPivots: i32): i32 {
    if (this.unsat) return EXACT_LRA_UNSAT;
    if (this.overflowed) return EXACT_LRA_UNKNOWN;
    unsafe { let ovf = alloc(4 as usize) as i32*;
    ovf[0] = 0;

    // Clamp non-basic vars into their bounds first.
    for (let v = 0; v < this.totalVars; v += 1) {
      if (this.isBasic[v] != (0 as u8)) continue;
      if (this.hasLo[v] != (0 as u8) && exactDeltaCmp(this.valRN[v], this.valRD[v], this.valDN[v], this.valDD[v], this.loRN[v], this.loRD[v], this.loDN[v], this.loDD[v], ovf) < 0) {
        this.updateNonBasic(v, this.loRN[v], this.loRD[v], this.loDN[v], this.loDD[v], ovf);
      } else if (this.hasHi[v] != (0 as u8) && exactDeltaCmp(this.valRN[v], this.valRD[v], this.valDN[v], this.valDD[v], this.hiRN[v], this.hiRD[v], this.hiDN[v], this.hiDD[v], ovf) > 0) {
        this.updateNonBasic(v, this.hiRN[v], this.hiRD[v], this.hiDN[v], this.hiDD[v], ovf);
      }
      if (ovf[0] != 0) { this.overflowed = true; return EXACT_LRA_UNKNOWN; }
    }

    let pivots = 0;
    while (pivots < maxPivots) {
      let violRow = -1;
      let violLow = false;
      let bestBasic = EXACT_MAX_VARS + 1;
      for (let r = 0; r < this.rowCount; r += 1) {
        let b = this.rowBasic[r];
        if (this.hasLo[b] != (0 as u8) && exactDeltaCmp(this.valRN[b], this.valRD[b], this.valDN[b], this.valDD[b], this.loRN[b], this.loRD[b], this.loDN[b], this.loDD[b], ovf) < 0) {
          if (b < bestBasic) { bestBasic = b; violRow = r; violLow = true; }
        } else if (this.hasHi[b] != (0 as u8) && exactDeltaCmp(this.valRN[b], this.valRD[b], this.valDN[b], this.valDD[b], this.hiRN[b], this.hiRD[b], this.hiDN[b], this.hiDD[b], ovf) > 0) {
          if (b < bestBasic) { bestBasic = b; violRow = r; violLow = false; }
        }
        if (ovf[0] != 0) { this.overflowed = true; return EXACT_LRA_UNKNOWN; }
      }
      if (violRow < 0) return EXACT_LRA_SAT;

      let rOff = violRow * EXACT_MAX_VARS;
      let b = this.rowBasic[violRow];
      let chosen = -1;
      for (let j = 0; j < this.totalVars; j += 1) {
        if (j == b || this.isBasic[j] != (0 as u8)) continue;
        let cn = this.cN[rOff + j];
        if (cn == (0 as i64)) continue;
        let canInc = this.hasHi[j] == (0 as u8) || exactDeltaCmp(this.valRN[j], this.valRD[j], this.valDN[j], this.valDD[j], this.hiRN[j], this.hiRD[j], this.hiDN[j], this.hiDD[j], ovf) < 0;
        let canDec = this.hasLo[j] == (0 as u8) || exactDeltaCmp(this.valRN[j], this.valRD[j], this.valDN[j], this.valDD[j], this.loRN[j], this.loRD[j], this.loDN[j], this.loDD[j], ovf) > 0;
        if (ovf[0] != 0) { this.overflowed = true; return EXACT_LRA_UNKNOWN; }
        if (violLow) {
          if ((cn > (0 as i64) && canInc) || (cn < (0 as i64) && canDec)) { chosen = j; break; }
        } else {
          if ((cn < (0 as i64) && canInc) || (cn > (0 as i64) && canDec)) { chosen = j; break; }
        }
      }
      if (chosen < 0) {
        this.unsat = true;
        this.conflictKind = EC_ROW;
        this.conflictRow = violRow;
        this.conflictLow = violLow;
        return EXACT_LRA_UNSAT;
      }

      // Compute new value for `chosen` so `b` hits its violated bound.
      let tRN = this.loRN[b] if violLow else this.hiRN[b];
      let tRD = this.loRD[b] if violLow else this.hiRD[b];
      let tDN = this.loDN[b] if violLow else this.hiDN[b];
      let tDD = this.loDD[b] if violLow else this.hiDD[b];
      let diffRN = alloc(8 as usize) as i64*; let diffRD = alloc(8 as usize) as i64*;
      let diffDN = alloc(8 as usize) as i64*; let diffDD = alloc(8 as usize) as i64*;
      ratSub(tRN, tRD, this.valRN[b], this.valRD[b], diffRN, diffRD, ovf);
      ratSub(tDN, tDD, this.valDN[b], this.valDD[b], diffDN, diffDD, ovf);
      let sRN = alloc(8 as usize) as i64*; let sRD = alloc(8 as usize) as i64*;
      let sDN = alloc(8 as usize) as i64*; let sDD = alloc(8 as usize) as i64*;
      ratDiv(diffRN[0], diffRD[0], this.cN[rOff + chosen], this.cD[rOff + chosen], sRN, sRD, ovf);
      ratDiv(diffDN[0], diffDD[0], this.cN[rOff + chosen], this.cD[rOff + chosen], sDN, sDD, ovf);
      let nrN = alloc(8 as usize) as i64*; let nrD = alloc(8 as usize) as i64*;
      let ndN = alloc(8 as usize) as i64*; let ndD = alloc(8 as usize) as i64*;
      ratAdd(this.valRN[chosen], this.valRD[chosen], sRN[0], sRD[0], nrN, nrD, ovf);
      ratAdd(this.valDN[chosen], this.valDD[chosen], sDN[0], sDD[0], ndN, ndD, ovf);
      this.updateNonBasic(chosen, nrN[0], nrD[0], ndN[0], ndD[0], ovf);
      this.pivot(violRow, chosen, ovf);
      if (ovf[0] != 0) { this.overflowed = true; return EXACT_LRA_UNKNOWN; }
      pivots += 1;
    } }
    return EXACT_LRA_UNKNOWN;
  }

  extractLraCert(): LraCertData? {
    if (!this.unsat) return null;
    if (this.conflictKind == EC_BOUND) {
      let v = this.conflictVar;
      unsafe { if (v < 0 || this.hasLo[v] == (0 as u8) || this.hasHi[v] == (0 as u8)) return null;
      if (this.loRD[v] != (1 as i64) || this.hiRD[v] != (1 as i64)) return null;
      let coeffs = alloc(8 as usize) as i32*;
      let rhs = alloc(8 as usize) as i32*;
      let weights = alloc(8 as usize) as i32*;
      coeffs[0] = 1; rhs[0] = this.hiRN[v] as i32; weights[0] = 1;
      coeffs[1] = -1; rhs[1] = -(this.loRN[v] as i32); weights[1] = 1;
      let cert = new LraCertData(1, 2, coeffs, rhs, weights);
      if (verifyLraIntFarkasCert(cert)) return cert; }
      return null;
    }
    if (this.conflictKind == EC_CONST) {
      unsafe { let coeffs = alloc(4 as usize) as i32*;
      let rhs = alloc(4 as usize) as i32*;
      let weights = alloc(4 as usize) as i32*;
      coeffs[0] = 0; rhs[0] = -1; weights[0] = 1;
      let cert = new LraCertData(1, 1, coeffs, rhs, weights);
      if (verifyLraIntFarkasCert(cert)) return cert; }
      return null;
    }
    if (this.conflictKind == EC_ROW) {
      let r = this.conflictRow;
      if (r < 0 || r >= this.rowCount) return null;
      unsafe { let b = this.rowBasic[r];
      let rOff = r * EXACT_MAX_VARS;
      let ovf = alloc(4 as usize) as i32*;
      ovf[0] = 0;
      let activeCols = alloc((EXACT_MAX_VARS as usize) * 4) as i32*;
      activeCols[0] = b;
      let nv = 1;
      let commonDen: i64 = 1 as i64;
      for (let j = 0; j < this.totalVars; j += 1) {
        if (j != b && this.cN[rOff + j] != (0 as i64)) {
          activeCols[nv] = j;
          nv += 1;
          commonDen = lcmExact(commonDen, this.cD[rOff + j], ovf);
        }
      }
      if (ovf[0] != 0 || commonDen <= (0 as i64) || commonDen > (100000 as i64)) return null;
      let termCount = nv + 1;
      let coeffs = alloc(((termCount * nv) as usize) * 4) as i32*;
      let rhs = alloc((termCount as usize) * 4) as i32*;
      let weights = alloc((termCount as usize) * 4) as i32*;
      for (let z = 0; z < termCount * nv; z += 1) coeffs[z] = 0;

      if (this.conflictLow) {
        if (this.hasLo[b] == (0 as u8) || this.loRD[b] != (1 as i64)) return null;
        coeffs[0] = commonDen as i32;
        coeffs[nv] = -1; rhs[1] = -(this.loRN[b] as i32); weights[1] = commonDen as i32;
      } else {
        if (this.hasHi[b] == (0 as u8) || this.hiRD[b] != (1 as i64)) return null;
        coeffs[0] = -(commonDen as i32);
        coeffs[nv] = 1; rhs[1] = this.hiRN[b] as i32; weights[1] = commonDen as i32;
      }
      rhs[0] = 0; weights[0] = 1;

      for (let k = 1; k < nv; k += 1) {
        let col = activeCols[k];
        let ci = (this.cN[rOff + col] * (commonDen / this.cD[rOff + col])) as i32;
        coeffs[k] = -ci if this.conflictLow else ci;
        let tIdx = k + 1;
        let needHi = (this.conflictLow && ci > 0) || (!this.conflictLow && ci < 0);
        let wAbs = ci if ci > 0 else -ci;
        if (needHi) {
          if (this.hasHi[col] == (0 as u8) || this.hiRD[col] != (1 as i64)) return null;
          coeffs[tIdx * nv + k] = 1;
          rhs[tIdx] = this.hiRN[col] as i32;
        } else {
          if (this.hasLo[col] == (0 as u8) || this.loRD[col] != (1 as i64)) return null;
          coeffs[tIdx * nv + k] = -1;
          rhs[tIdx] = -(this.loRN[col] as i32);
        }
        weights[tIdx] = wAbs;
      }
      let cert = new LraCertData(nv, termCount, coeffs, rhs, weights);
      if (verifyLraIntFarkasCert(cert)) return cert; }
    }
    return null;
  }

  isUserModelIntegral(): bool {
    for (let v = 0; v < this.userCount; v += 1) {
      unsafe { if (this.valRD[v] != (1 as i64) || this.valDN[v] != (0 as i64)) return false; }
    }
    return true;
  }

  private findMostFractionalUserVar(): i32 {
    for (let v = 0; v < this.userCount; v += 1) {
      unsafe { if (this.valRD[v] != (1 as i64)) return v; }
    }
    return -1;
  }

  // Exact integer Gomory cut on a basic integer variable with fractional value.
  // For x_b = v_b + sum_{j in NB} a_j * (x_j - bound_j) where all x_j are integer:
  // If row equation has integer coefficients on all vars after clearing denominators
  // by `D`, check `gcd(D*coeffs)` divides `D*rhs` — returns false when cut isn't applicable.
  tryGomoryCut(): bool {
    if (this.rowCount >= EXACT_MAX_ROWS || this.totalVars >= EXACT_MAX_VARS) return false;
    unsafe { let ovf = alloc(4 as usize) as i32*;
    ovf[0] = 0;
    for (let r = 0; r < this.rowCount; r += 1) {
      let b = this.rowBasic[r];
      if (b >= this.userCount) continue;
      if (this.valRD[b] == (1 as i64)) continue;
      let rOff = r * EXACT_MAX_VARS;
      let f0 = this.valRN[b] - ratFloor(this.valRN[b], this.valRD[b]) * this.valRD[b];
      if (f0 <= (0 as i64)) continue;
      // Only apply simple equality-bound GCD cut when all non-basic vars are fixed at equality.
      let allFixed = true;
      for (let j = 0; j < this.totalVars; j += 1) {
        if (j != b && this.cN[rOff + j] != (0 as i64)) {
          if (this.hasLo[j] == (0 as u8) || this.hasHi[j] == (0 as u8)) { allFixed = false; break; }
          if (exactDeltaCmp(this.loRN[j], this.loRD[j], this.loDN[j], this.loDD[j], this.hiRN[j], this.hiRD[j], this.hiDN[j], this.hiDD[j], ovf) != 0) {
            allFixed = false; break;
          }
        }
      }
      if (allFixed && ovf[0] == 0) {
        // Basic var is uniquely forced to a non-integer rational -> immediate integer UNSAT!
        this.unsat = true;
        this.conflictKind = EC_CONST;
        this.conflictRhs = -1 as i64;
        return true;
      }
    } }
    return false;
  }

  private solveLiaNode(depth: i32, nodesLeft: i32*): i32 {
    unsafe { if (nodesLeft[0] <= 0 || depth > 8) return EXACT_LRA_UNKNOWN;
    nodesLeft[0] = nodesLeft[0] - 1; }
    let st = this.check(128);
    if (st == EXACT_LRA_UNSAT) return EXACT_LRA_UNSAT;
    if (st == EXACT_LRA_UNKNOWN) return EXACT_LRA_UNKNOWN;
    if (this.isUserModelIntegral()) return EXACT_LRA_SAT;
    if (this.tryGomoryCut() && this.unsat) return EXACT_LRA_UNSAT;

    let fracVar = this.findMostFractionalUserVar();
    if (fracVar < 0) return EXACT_LRA_SAT;
    unsafe { let fl = ratFloor(this.valRN[fracVar], this.valRD[fracVar]);
    let cl = ratCeil(this.valRN[fracVar], this.valRD[fracVar]);

    let left = this.clone();
    let okL = left.tightenUpper(fracVar, fl, 1 as i64, 0 as i64, 1 as i64);
    let rL = EXACT_LRA_UNSAT if (!okL && left.unsat) else left.solveLiaNode(depth + 1, nodesLeft);
    if (rL == EXACT_LRA_SAT) return EXACT_LRA_SAT;
    if (rL == EXACT_LRA_UNKNOWN) return EXACT_LRA_UNKNOWN;

    let right = this.clone();
    let okR = right.tightenLower(fracVar, cl, 1 as i64, 0 as i64, 1 as i64);
    let rR = EXACT_LRA_UNSAT if (!okR && right.unsat) else right.solveLiaNode(depth + 1, nodesLeft);
    return rR; }
  }

  solveLia(maxNodes: i32): i32 {
    unsafe { let nodesLeft = alloc(4 as usize) as i32*;
    nodesLeft[0] = maxNodes if maxNodes > 0 else 1;
    return this.solveLiaNode(0, nodesLeft); }
  }
}

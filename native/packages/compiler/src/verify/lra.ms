// SPDX-License-Identifier: AGPL-3.0-or-later
// Compact Dutertre-de Moura General Simplex tableau with (real, delta) pairs for strict bounds.
// Ported from packages/compiler/std/verify/lra-simplex.ms for native stage0-compatible compilation.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { LraCertData, verifyLraIntFarkasCert } from "./cert";

export const LRA_UNSAT: i32 = 0;
export const LRA_SAT: i32 = 1;
export const LRA_UNKNOWN: i32 = 2;

export const LRA_MAX_USER_VARS: i32 = 24;
export const LRA_MAX_ROWS: i32 = 24;
export const LRA_MAX_VARS: i32 = 48;

export const LRA_OP_LE: i32 = 0;
export const LRA_OP_LT: i32 = 1;
export const LRA_OP_GE: i32 = 2;
export const LRA_OP_GT: i32 = 3;
export const LRA_OP_EQ: i32 = 4;

const LRA_EPS: f64 = 1.0e-11;
const LRA_ZERO_EPS: f64 = 1.0e-12;
const LRA_CERT_EPS: f64 = 1.0e-8;

const LRA_CONFLICT_NONE: i32 = 0;
const LRA_CONFLICT_BOUND: i32 = 1;
const LRA_CONFLICT_CONST: i32 = 2;
const LRA_CONFLICT_ROW: i32 = 3;

function f64Abs(x: f64): f64 {
  if (x < 0.0) return -x;
  return x;
}

function approxScaleToInt(x: f64, scale: i32, out: i32*): bool {
  let scaled = x * (scale as f64);
  if (scaled > 1.0e8 || scaled < -1.0e8 || scaled != scaled) return false;
  let r: i32 = (scaled + 0.5) as i32 if scaled >= 0.0 else (scaled - 0.5) as i32;
  if (f64Abs(scaled - (r as f64)) > 1.0e-6) return false;
  unsafe { out[0] = r; }
  return true;
}

function tightenBoundInt(valR: f64, valD: f64, isUpper: bool, scale: i32, out: i32*): bool {
  if (!approxScaleToInt(valR, scale, out)) return false;
  unsafe { let v = out[0];
  if (isUpper && valD < -LRA_ZERO_EPS) {
    v -= 1;
  } else if (!isUpper && valD > LRA_ZERO_EPS) {
    v += 1;
  }
  out[0] = v; }
  return true;
}

function deltaCmp(ar: f64, ad: f64, br: f64, bd: f64): i32 {
  if (ar < br - LRA_EPS) return -1;
  if (ar > br + LRA_EPS) return 1;
  if (ad < bd - LRA_EPS) return -1;
  if (ad > bd + LRA_EPS) return 1;
  return 0;
}

export class LraTableau {
  userCount: i32;
  totalVars: i32;
  rowCount: i32;
  varPtrs: usize*;
  varLens: i32*;
  rowBasic: i32*;
  coeffs: f64*;
  hasLo: i32*;
  loR: f64*;
  loD: f64*;
  hasHi: i32*;
  hiR: f64*;
  hiD: f64*;
  valR: f64*;
  valD: f64*;
  isBasic: i32*;
  origCoeffs: f64*;
  rowMult: f64*;
  conflictKind: i32;
  conflictVar: i32;
  conflictRow: i32;
  conflictLow: bool;
  conflictOp: i32;
  conflictRhs: f64;
  unsat: bool;

  constructor() {
    this.userCount = 0;
    this.totalVars = LRA_MAX_USER_VARS;
    this.rowCount = 0;
    this.unsat = false;
    this.conflictKind = LRA_CONFLICT_NONE;
    this.conflictVar = -1;
    this.conflictRow = -1;
    this.conflictLow = false;
    this.conflictOp = 0;
    this.conflictRhs = 0.0;
    unsafe { this.varPtrs = alloc((LRA_MAX_USER_VARS * 8) as usize) as usize*;
    this.varLens = alloc((LRA_MAX_USER_VARS * 4) as usize) as i32*;
    this.rowBasic = alloc((LRA_MAX_ROWS * 4) as usize) as i32*;
    this.coeffs = alloc((LRA_MAX_ROWS * LRA_MAX_VARS * 8) as usize) as f64*;
    this.origCoeffs = alloc((LRA_MAX_ROWS * LRA_MAX_VARS * 8) as usize) as f64*;
    this.rowMult = alloc((LRA_MAX_ROWS * LRA_MAX_ROWS * 8) as usize) as f64*;
    this.hasLo = alloc((LRA_MAX_VARS * 4) as usize) as i32*;
    this.loR = alloc((LRA_MAX_VARS * 8) as usize) as f64*;
    this.loD = alloc((LRA_MAX_VARS * 8) as usize) as f64*;
    this.hasHi = alloc((LRA_MAX_VARS * 4) as usize) as i32*;
    this.hiR = alloc((LRA_MAX_VARS * 8) as usize) as f64*;
    this.hiD = alloc((LRA_MAX_VARS * 8) as usize) as f64*;
    this.valR = alloc((LRA_MAX_VARS * 8) as usize) as f64*;
    this.valD = alloc((LRA_MAX_VARS * 8) as usize) as f64*;
    this.isBasic = alloc((LRA_MAX_VARS * 4) as usize) as i32*; }

    let i: i32 = 0;
    while (i < LRA_MAX_VARS) {
      unsafe { this.hasLo[i] = 0;
      this.loR[i] = 0.0;
      this.loD[i] = 0.0;
      this.hasHi[i] = 0;
      this.hiR[i] = 0.0;
      this.hiD[i] = 0.0;
      this.valR[i] = 0.0;
      this.valD[i] = 0.0;
      this.isBasic[i] = 0; }
      i += 1;
    }
    let totalCells = LRA_MAX_ROWS * LRA_MAX_VARS;
    i = 0;
    while (i < totalCells) {
      unsafe { this.coeffs[i] = 0.0;
      this.origCoeffs[i] = 0.0; }
      i += 1;
    }
    let totalMult = LRA_MAX_ROWS * LRA_MAX_ROWS;
    i = 0;
    while (i < totalMult) {
      unsafe { this.rowMult[i] = 0.0; }
      i += 1;
    }
  }

  reset(): void {
    this.userCount = 0;
    this.totalVars = LRA_MAX_USER_VARS;
    this.rowCount = 0;
    this.unsat = false;
    this.conflictKind = LRA_CONFLICT_NONE;
    this.conflictVar = -1;
    this.conflictRow = -1;
    this.conflictLow = false;
    this.conflictOp = 0;
    this.conflictRhs = 0.0;
    let i: i32 = 0;
    while (i < LRA_MAX_VARS) {
      unsafe { this.hasLo[i] = 0;
      this.loR[i] = 0.0;
      this.loD[i] = 0.0;
      this.hasHi[i] = 0;
      this.hiR[i] = 0.0;
      this.hiD[i] = 0.0;
      this.valR[i] = 0.0;
      this.valD[i] = 0.0;
      this.isBasic[i] = 0; }
      i += 1;
    }
    let totalCells = LRA_MAX_ROWS * LRA_MAX_VARS;
    i = 0;
    while (i < totalCells) {
      unsafe { this.coeffs[i] = 0.0;
      this.origCoeffs[i] = 0.0; }
      i += 1;
    }
    let totalMult = LRA_MAX_ROWS * LRA_MAX_ROWS;
    i = 0;
    while (i < totalMult) {
      unsafe { this.rowMult[i] = 0.0; }
      i += 1;
    }
  }

  findVar(name: String): i32 {
    let i: i32 = 0;
    while (i < this.userCount) {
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
    if (this.userCount >= LRA_MAX_USER_VARS) return -1;
    let idx = this.userCount;
    unsafe { this.varPtrs[idx] = name.data as usize;
    this.varLens[idx] = name.len as i32; }
    this.userCount = idx + 1;
    return idx;
  }

  tightenLo(v: i32, r: f64, d: f64): bool {
    if (v < 0 || v >= LRA_MAX_VARS) return false;
    unsafe { if (this.hasLo[v] == 0 || deltaCmp(r, d, this.loR[v], this.loD[v]) > 0) {
      this.hasLo[v] = 1;
      this.loR[v] = r;
      this.loD[v] = d;
    }
    if (this.hasHi[v] != 0 && deltaCmp(this.loR[v], this.loD[v], this.hiR[v], this.hiD[v]) > 0) {
      this.unsat = true;
      this.conflictKind = LRA_CONFLICT_BOUND;
      this.conflictVar = v;
      return false;
    } }
    return true;
  }

  tightenHi(v: i32, r: f64, d: f64): bool {
    if (v < 0 || v >= LRA_MAX_VARS) return false;
    unsafe { if (this.hasHi[v] == 0 || deltaCmp(r, d, this.hiR[v], this.hiD[v]) < 0) {
      this.hasHi[v] = 1;
      this.hiR[v] = r;
      this.hiD[v] = d;
    }
    if (this.hasLo[v] != 0 && deltaCmp(this.loR[v], this.loD[v], this.hiR[v], this.hiD[v]) > 0) {
      this.unsat = true;
      this.conflictKind = LRA_CONFLICT_BOUND;
      this.conflictVar = v;
      return false;
    } }
    return true;
  }

  private applyBoundOp(v: i32, op: i32, rhs: f64): bool {
    if (op == LRA_OP_LE) return this.tightenHi(v, rhs, 0.0);
    if (op == LRA_OP_LT) return this.tightenHi(v, rhs, -1.0);
    if (op == LRA_OP_GE) return this.tightenLo(v, rhs, 0.0);
    if (op == LRA_OP_GT) return this.tightenLo(v, rhs, 1.0);
    if (op == LRA_OP_EQ) {
      if (!this.tightenLo(v, rhs, 0.0)) return false;
      return this.tightenHi(v, rhs, 0.0);
    }
    return true;
  }

  private flipOp(op: i32): i32 {
    if (op == LRA_OP_LE) return LRA_OP_GE;
    if (op == LRA_OP_LT) return LRA_OP_GT;
    if (op == LRA_OP_GE) return LRA_OP_LE;
    if (op == LRA_OP_GT) return LRA_OP_LT;
    return op;
  }

  // Adds `sum_{j < nUsers} userCoeffs[j] * x_j op rhs`.
  // Returns false if immediately inconsistent.
  addConstraint(userCoeffs: f64*, nUsers: i32, op: i32, rhs: f64): bool {
    if (this.unsat) return false;
    let nzCount: i32 = 0;
    let lastVar: i32 = -1;
    let lastCoeff: f64 = 0.0;
    let j: i32 = 0;
    while (j < nUsers) {
      unsafe { let c = userCoeffs[j];
      if (f64Abs(c) > LRA_ZERO_EPS) {
        nzCount += 1;
        lastVar = j;
        lastCoeff = c;
      } }
      j += 1;
    }
    if (nzCount == 0) {
      let ok = true;
      if (op == LRA_OP_LE) ok = 0.0 <= rhs + LRA_EPS;
      else if (op == LRA_OP_LT) ok = 0.0 < rhs - LRA_EPS;
      else if (op == LRA_OP_GE) ok = 0.0 >= rhs - LRA_EPS;
      else if (op == LRA_OP_GT) ok = 0.0 > rhs + LRA_EPS;
      else if (op == LRA_OP_EQ) ok = f64Abs(rhs) <= LRA_EPS;
      if (!ok) {
        this.unsat = true;
        this.conflictKind = LRA_CONFLICT_CONST;
        this.conflictOp = op;
        this.conflictRhs = rhs;
      }
      return ok;
    }
    if (nzCount == 1) {
      let scaledRhs = rhs / lastCoeff;
      let effOp = this.flipOp(op) if lastCoeff < 0.0 else op;
      return this.applyBoundOp(lastVar, effOp, scaledRhs);
    }
    if (this.totalVars >= LRA_MAX_VARS || this.rowCount >= LRA_MAX_ROWS) {
      // Bound exceeded: conservatively drop constraint (keeps refutation sound).
      return true;
    }
    let s = this.totalVars;
    this.totalVars = s + 1;
    let r = this.rowCount;
    this.rowCount = r + 1;
    unsafe { this.rowBasic[r] = s;
    this.isBasic[s] = 1; }

    let rowOff = r * LRA_MAX_VARS;
    let vr: f64 = 0.0;
    let vd: f64 = 0.0;
    j = 0;
    while (j < nUsers) {
      unsafe { let c = userCoeffs[j];
      if (f64Abs(c) > LRA_ZERO_EPS) {
        this.coeffs[rowOff + j] = c;
        this.origCoeffs[rowOff + j] = c;
        vr += c * this.valR[j];
        vd += c * this.valD[j];
      } }
      j += 1;
    }
    unsafe { this.coeffs[rowOff + s] = -1.0;
    this.origCoeffs[rowOff + s] = -1.0;
    this.rowMult[r * LRA_MAX_ROWS + r] = 1.0;
    this.valR[s] = vr;
    this.valD[s] = vd; }
    return this.applyBoundOp(s, op, rhs);
  }

  private canIncrease(v: i32): bool {
    unsafe { if (this.hasHi[v] == 0) return true;
    return deltaCmp(this.valR[v], this.valD[v], this.hiR[v], this.hiD[v]) < 0; }
  }

  private canDecrease(v: i32): bool {
    unsafe { if (this.hasLo[v] == 0) return true;
    return deltaCmp(this.valR[v], this.valD[v], this.loR[v], this.loD[v]) > 0; }
  }

  private updateNonBasic(v: i32, newR: f64, newD: f64): void {
    unsafe { let dR = newR - this.valR[v];
    let dD = newD - this.valD[v];
    if (f64Abs(dR) <= LRA_ZERO_EPS && f64Abs(dD) <= LRA_ZERO_EPS) return;
    this.valR[v] = newR;
    this.valD[v] = newD;
    let r: i32 = 0;
    while (r < this.rowCount) {
      let c = this.coeffs[r * LRA_MAX_VARS + v];
      if (f64Abs(c) > LRA_ZERO_EPS) {
        let b = this.rowBasic[r];
        this.valR[b] += c * dR;
        this.valD[b] += c * dD;
      }
      r += 1;
    } }
  }

  // Standard Dutertre-de Moura pivot swapping basic `leaveVar` and non-basic `enterVar`.
  // Row invariant: sum_k coeffs[r, k] * x_k = 0 with coeffs[r, rowBasic[r]] = -1.0.
  private pivot(rowIdx: i32, enterVar: i32): void {
    unsafe { let leaveVar = this.rowBasic[rowIdx];
    let pOff = rowIdx * LRA_MAX_VARS;
    let aRe = this.coeffs[pOff + enterVar];
    let inv = -1.0 / aRe;
    let k: i32 = 0;
    while (k < this.totalVars) {
      this.coeffs[pOff + k] *= inv;
      k += 1;
    }
    this.coeffs[pOff + enterVar] = -1.0;
    let pmOff = rowIdx * LRA_MAX_ROWS;
    let m: i32 = 0;
    while (m < this.rowCount) {
      this.rowMult[pmOff + m] *= inv;
      m += 1;
    }

    let r: i32 = 0;
    while (r < this.rowCount) {
      if (r != rowIdx) {
        let rOff = r * LRA_MAX_VARS;
        let factor = this.coeffs[rOff + enterVar];
        if (f64Abs(factor) > LRA_ZERO_EPS) {
          this.coeffs[rOff + enterVar] = 0.0;
          k = 0;
          while (k < this.totalVars) {
            if (k != enterVar) {
              this.coeffs[rOff + k] += factor * this.coeffs[pOff + k];
              if (f64Abs(this.coeffs[rOff + k]) <= LRA_ZERO_EPS) {
                this.coeffs[rOff + k] = 0.0;
              }
            }
            k += 1;
          }
          let rmOff = r * LRA_MAX_ROWS;
          m = 0;
          while (m < this.rowCount) {
            this.rowMult[rmOff + m] += factor * this.rowMult[pmOff + m];
            m += 1;
          }
        }
      }
      r += 1;
    }
    this.isBasic[leaveVar] = 0;
    this.isBasic[enterVar] = 1;
    this.rowBasic[rowIdx] = enterVar; }
  }

  check(maxPivots: i32): i32 {
    if (this.unsat) return LRA_UNSAT;

    // Snap every non-basic variable into its [lo, hi] interval.
    let v: i32 = 0;
    while (v < this.totalVars) {
      unsafe { if (this.isBasic[v] == 0) {
        if (this.hasLo[v] != 0 && deltaCmp(this.valR[v], this.valD[v], this.loR[v], this.loD[v]) < 0) {
          this.updateNonBasic(v, this.loR[v], this.loD[v]);
        } else if (this.hasHi[v] != 0 && deltaCmp(this.valR[v], this.valD[v], this.hiR[v], this.hiD[v]) > 0) {
          this.updateNonBasic(v, this.hiR[v], this.hiD[v]);
        }
      } }
      v += 1;
    }

    let pivots: i32 = 0;
    while (pivots < maxPivots) {
      let violRow: i32 = -1;
      let violLow: bool = false;
      let r: i32 = 0;
      while (r < this.rowCount) {
        unsafe { let b = this.rowBasic[r];
        if (this.hasLo[b] != 0 && deltaCmp(this.valR[b], this.valD[b], this.loR[b], this.loD[b]) < 0) {
          violRow = r;
          violLow = true;
          break;
        }
        if (this.hasHi[b] != 0 && deltaCmp(this.valR[b], this.valD[b], this.hiR[b], this.hiD[b]) > 0) {
          violRow = r;
          violLow = false;
          break;
        } }
        r += 1;
      }
      if (violRow < 0) return LRA_SAT;

      unsafe { let b = this.rowBasic[violRow];
      let rowOff = violRow * LRA_MAX_VARS;
      let enterVar: i32 = -1;
      let j: i32 = 0;
      while (j < this.totalVars) {
        if (this.isBasic[j] == 0) {
          let c = this.coeffs[rowOff + j];
          if (violLow) {
            if ((c > LRA_ZERO_EPS && this.canIncrease(j)) || (c < -LRA_ZERO_EPS && this.canDecrease(j))) {
              enterVar = j;
              break;
            }
          } else {
            if ((c < -LRA_ZERO_EPS && this.canIncrease(j)) || (c > LRA_ZERO_EPS && this.canDecrease(j))) {
              enterVar = j;
              break;
            }
          }
        }
        j += 1;
      }
      if (enterVar < 0) {
        this.conflictKind = LRA_CONFLICT_ROW;
        this.conflictRow = violRow;
        this.conflictLow = violLow;
        return LRA_UNSAT;
      }

      let targetR = this.loR[b] if violLow else this.hiR[b];
      let targetD = this.loD[b] if violLow else this.hiD[b];
      this.pivot(violRow, enterVar);
      this.updateNonBasic(b, targetR, targetD); }
      pivots += 1;
    }
    return LRA_UNKNOWN;
  }

  // Independent TCB Farkas verifier for LRA_UNSAT conflicts.
  // Confirms that the recorded conflict (single-var bound, constant row, or pivoted
  // simplex row reconstructed from `origCoeffs` via `rowMult`) yields a strict contradiction.
  verifyUnsatCert(): bool {
    if (this.conflictKind == LRA_CONFLICT_BOUND) {
      let v = this.conflictVar;
      if (v < 0 || v >= LRA_MAX_VARS) return false;
      unsafe { return this.hasLo[v] != 0 && this.hasHi[v] != 0 &&
        deltaCmp(this.loR[v], this.loD[v], this.hiR[v], this.hiD[v]) > 0; }
    }
    if (this.conflictKind == LRA_CONFLICT_CONST) {
      let op = this.conflictOp;
      let rhs = this.conflictRhs;
      if (op == LRA_OP_LE) return !(0.0 <= rhs + LRA_EPS);
      if (op == LRA_OP_LT) return !(0.0 < rhs - LRA_EPS);
      if (op == LRA_OP_GE) return !(0.0 >= rhs - LRA_EPS);
      if (op == LRA_OP_GT) return !(0.0 > rhs + LRA_EPS);
      if (op == LRA_OP_EQ) return !(f64Abs(rhs) <= LRA_EPS);
      return false;
    }
    if (this.conflictKind == LRA_CONFLICT_ROW) {
      let r = this.conflictRow;
      if (r < 0 || r >= this.rowCount) return false;
      unsafe { let b = this.rowBasic[r];
      if (b < 0 || b >= this.totalVars) return false;
      let rOff = r * LRA_MAX_VARS;
      let rmOff = r * LRA_MAX_ROWS;
      // 1. Independently verify the derived row equals `sum_m rowMult[r, m] * origCoeffs[m, *]`.
      let col: i32 = 0;
      while (col < this.totalVars) {
        let recon: f64 = 0.0;
        let m: i32 = 0;
        while (m < this.rowCount) {
          let w = this.rowMult[rmOff + m];
          if (f64Abs(w) > LRA_ZERO_EPS) {
            recon += w * this.origCoeffs[m * LRA_MAX_VARS + col];
          }
          m += 1;
        }
        if (f64Abs(recon - this.coeffs[rOff + col]) > LRA_CERT_EPS) return false;
        col += 1;
      }
      // 2. Independently sum the non-basic variable bounds to confirm strict bound violation on `b`.
      if (f64Abs(this.coeffs[rOff + b] + 1.0) > LRA_CERT_EPS) return false;
      let boundR: f64 = 0.0;
      let boundD: f64 = 0.0;
      let j: i32 = 0;
      while (j < this.totalVars) {
        if (j != b) {
          let c = this.coeffs[rOff + j];
          if (f64Abs(c) > LRA_ZERO_EPS) {
            if (this.conflictLow) {
              // Proving x_b <= boundR + boundD*eps < lo[b]
              if (c > 0.0) {
                if (this.hasHi[j] == 0) return false;
                boundR += c * this.hiR[j];
                boundD += c * this.hiD[j];
              } else {
                if (this.hasLo[j] == 0) return false;
                boundR += c * this.loR[j];
                boundD += c * this.loD[j];
              }
            } else {
              // Proving x_b >= boundR + boundD*eps > hi[b]
              if (c > 0.0) {
                if (this.hasLo[j] == 0) return false;
                boundR += c * this.loR[j];
                boundD += c * this.loD[j];
              } else {
                if (this.hasHi[j] == 0) return false;
                boundR += c * this.hiR[j];
                boundD += c * this.hiD[j];
              }
            }
          }
        }
        j += 1;
      }
      if (this.conflictLow) {
        if (this.hasLo[b] == 0) return false;
        return deltaCmp(this.loR[b], this.loD[b], boundR, boundD) > 0;
      }
      if (this.hasHi[b] == 0) return false;
      return deltaCmp(boundR, boundD, this.hiR[b], this.hiD[b]) > 0; }
    }
    return false;
  }

  // Extract a self-contained exact-integer Farkas certificate verified by `verifyLraIntFarkasCert`.
  // Returns null if coefficients or bounds cannot be scaled cleanly to exact integers.
  extractIntFarkasCert(): LraCertData? {
    unsafe { let tmp = alloc(4 as usize) as i32*;
    if (this.conflictKind == LRA_CONFLICT_BOUND) {
      let v = this.conflictVar;
      if (v < 0 || v >= LRA_MAX_VARS || this.hasLo[v] == 0 || this.hasHi[v] == 0) return null;
      let loVal = alloc(4 as usize) as i32*;
      let hiVal = alloc(4 as usize) as i32*;
      if (!tightenBoundInt(this.loR[v], this.loD[v], false, 1, loVal)) return null;
      if (!tightenBoundInt(this.hiR[v], this.hiD[v], true, 1, hiVal)) return null;
      let nv: i32 = 1;
      let coeffs = alloc(8 as usize) as i32*;
      let rhs = alloc(8 as usize) as i32*;
      let weights = alloc(8 as usize) as i32*;
      coeffs[0] = 1; rhs[0] = hiVal[0]; weights[0] = 1;
      coeffs[1] = -1; rhs[1] = -loVal[0]; weights[1] = 1;
      let cert = new LraCertData(nv, 2, coeffs, rhs, weights);
      if (verifyLraIntFarkasCert(cert)) return cert;
      return null;
    }
    if (this.conflictKind == LRA_CONFLICT_CONST) {
      let rhsInt: i32 = -1;
      if (approxScaleToInt(this.conflictRhs, 1, tmp)) {
        rhsInt = tmp[0];
        if (this.conflictOp == LRA_OP_LT) rhsInt -= 1;
        else if (this.conflictOp == LRA_OP_GE) rhsInt = -rhsInt;
        else if (this.conflictOp == LRA_OP_GT) rhsInt = -rhsInt - 1;
      }
      let coeffs = alloc(4 as usize) as i32*;
      let rhs = alloc(4 as usize) as i32*;
      let weights = alloc(4 as usize) as i32*;
      coeffs[0] = 0; rhs[0] = rhsInt; weights[0] = 1;
      let cert = new LraCertData(1, 1, coeffs, rhs, weights);
      if (verifyLraIntFarkasCert(cert)) return cert;
      return null;
    }
    if (this.conflictKind == LRA_CONFLICT_ROW) {
      let r = this.conflictRow;
      if (r < 0 || r >= this.rowCount) return null;
      let b = this.rowBasic[r];
      if (b < 0 || b >= this.totalVars) return null;
      let rOff = r * LRA_MAX_VARS;

      // Map active columns (basic var + nonzero row entries) to compact indices 0..nv-1.
      let colMap = alloc((LRA_MAX_VARS as usize) * 4) as i32*;
      let activeCols = alloc((LRA_MAX_VARS as usize) * 4) as i32*;
      let j: i32 = 0;
      while (j < LRA_MAX_VARS) {
        colMap[j] = -1;
        j += 1;
      }
      colMap[b] = 0;
      activeCols[0] = b;
      let nv: i32 = 1;
      j = 0;
      while (j < this.totalVars) {
        if (j != b && f64Abs(this.coeffs[rOff + j]) > LRA_ZERO_EPS) {
          colMap[j] = nv;
          activeCols[nv] = j;
          nv += 1;
        }
        j += 1;
      }
      let termCount = nv + 1;
      let scales = alloc(28 as usize) as i32*;
      scales[0] = 1; scales[1] = 2; scales[2] = 3; scales[3] = 4;
      scales[4] = 6; scales[5] = 12; scales[6] = 60;

      let si: i32 = 0;
      while (si < 7) {
        let dScale = scales[si];
        let ok = true;
        let intC = alloc((nv as usize) * 4) as i32*;
        let intB = alloc((nv as usize) * 4) as i32*;
        intC[0] = dScale;

        // Basic variable bound (use scale 1 since integer bounds scale by D via weight D).
        if (this.conflictLow) {
          if (this.hasLo[b] == 0 || !tightenBoundInt(this.loR[b], this.loD[b], false, 1, tmp)) {
            ok = false;
          } else {
            intB[0] = tmp[0];
          }
        } else {
          if (this.hasHi[b] == 0 || !tightenBoundInt(this.hiR[b], this.hiD[b], true, 1, tmp)) {
            ok = false;
          } else {
            intB[0] = tmp[0];
          }
        }

        let k: i32 = 1;
        while (ok && k < nv) {
          let col = activeCols[k];
          if (!approxScaleToInt(this.coeffs[rOff + col], dScale, tmp) || tmp[0] == 0) {
            ok = false;
            break;
          }
          let ci = tmp[0];
          intC[k] = ci;
          let needHi = (this.conflictLow && ci > 0) || (!this.conflictLow && ci < 0);
          if (needHi) {
            if (this.hasHi[col] == 0 || !tightenBoundInt(this.hiR[col], this.hiD[col], true, 1, tmp)) {
              ok = false;
            } else {
              intB[k] = tmp[0];
            }
          } else {
            if (this.hasLo[col] == 0 || !tightenBoundInt(this.loR[col], this.loD[col], false, 1, tmp)) {
              ok = false;
            } else {
              intB[k] = tmp[0];
            }
          }
          k += 1;
        }

        if (ok) {
          let coeffs = alloc(((termCount * nv) as usize) * 4) as i32*;
          let rhs = alloc((termCount as usize) * 4) as i32*;
          let weights = alloc((termCount as usize) * 4) as i32*;
          let z: i32 = 0;
          while (z < termCount * nv) {
            coeffs[z] = 0;
            z += 1;
          }
          // Term 0: scaled row equality oriented to cancel basic var bound.
          if (this.conflictLow) {
            coeffs[0] = dScale;
            k = 1;
            while (k < nv) { coeffs[k] = -intC[k]; k += 1; }
          } else {
            coeffs[0] = -dScale;
            k = 1;
            while (k < nv) { coeffs[k] = intC[k]; k += 1; }
          }
          rhs[0] = 0;
          weights[0] = 1;

          // Term 1: basic variable bound with weight dScale.
          if (this.conflictLow) {
            coeffs[nv + 0] = -1;
            rhs[1] = -intB[0];
          } else {
            coeffs[nv + 0] = 1;
            rhs[1] = intB[0];
          }
          weights[1] = dScale;

          // Terms 2..nv: non-basic variable bounds.
          k = 1;
          while (k < nv) {
            let tIdx = k + 1;
            let ci = intC[k];
            let needHi = (this.conflictLow && ci > 0) || (!this.conflictLow && ci < 0);
            let wAbs = ci if ci > 0 else -ci;
            if (needHi) {
              coeffs[tIdx * nv + k] = 1;
              rhs[tIdx] = intB[k];
            } else {
              coeffs[tIdx * nv + k] = -1;
              rhs[tIdx] = -intB[k];
            }
            weights[tIdx] = wAbs;
            k += 1;
          }
          let cert = new LraCertData(nv, termCount, coeffs, rhs, weights);
          if (verifyLraIntFarkasCert(cert)) return cert;
        }
        si += 1;
      }
    } }
    return null;
  }

  // Format a concrete satisfying assignment (counterexample) when `check()` returned `LRA_SAT`.
  formatModel(b: ByteBuffer): bool {
    if (this.userCount <= 0) return false;
    let first = true;
    let i: i32 = 0;
    while (i < this.userCount) {
      if (!first) b.writeString(", " as u8*);
      unsafe { b.writeView(String.new(this.varPtrs[i], this.varLens[i] as isize)); }
      b.writeString(" = " as u8*);
      unsafe { let r = this.valR[i];
      let d = this.valD[i];
      // Nudge strict-bound delta slightly so strict inequalities are visibly satisfied.
      let eff = r;
      if (d > LRA_ZERO_EPS) eff = r + 1.0;
      else if (d < -LRA_ZERO_EPS) eff = r - 1.0;
      let iv = eff as i32;
      if (f64Abs(eff - (iv as f64)) < 1.0e-6) {
        b.writeDecimalI32(iv);
      } else {
        let scaled = (eff * 100.0) as i32;
        if (scaled < 0) {
          b.writeByte('-' as u8);
          scaled = -scaled;
        }
        b.writeDecimalI32(scaled / 100);
        b.writeByte('.' as u8);
        let frac = scaled % 100;
        if (frac < 10) b.writeByte('0' as u8);
        b.writeDecimalI32(frac);
      } }
      first = false;
      i += 1;
    }
    return true;
  }
}

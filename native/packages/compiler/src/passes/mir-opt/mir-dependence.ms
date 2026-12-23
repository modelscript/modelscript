// SPDX-License-Identifier: AGPL-3.0-or-later
// Affine Loop-Carried Dependence Analyzer (GCD + Banerjee + bounded witness search)
// and MIR counted-loop dependence/vectorizability extractor.
// Ported and adapted from packages/compiler/std/verify/ai-heap-interproc.ms.
// Zero generics; pure SoA linear-memory structures.
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { MirFunc, MirModule } from "../../ir/mir";
import { mirAnalyzeFunc } from "../../ir/mir-cfg";
import {
  MIR_CC_SLT,
  MIR_CC_ULT,
  MIR_OP_ADD,
  MIR_OP_ATOMIC_CAS,
  MIR_OP_ATOMIC_LOAD,
  MIR_OP_ATOMIC_RMW,
  MIR_OP_ATOMIC_STORE,
  MIR_OP_BARRIER,
  MIR_OP_BUILTIN,
  MIR_OP_CALL,
  MIR_OP_CALL_INDIRECT,
  MIR_OP_CONST_INT,
  MIR_OP_FENCE,
  MIR_OP_FIELD_ADDR,
  MIR_OP_GLOBAL_STORE,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LOAD,
  MIR_OP_MEM_COPY,
  MIR_OP_MEM_FILL,
  MIR_OP_MEM_GROW,
  MIR_OP_MEM_ZEROIZE,
  MIR_OP_MUL,
  MIR_OP_ND_LOAD,
  MIR_OP_ND_STORE,
  MIR_OP_SHL,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  MIR_OP_SUB,
  MIR_OP_SUBGROUP_OP,
  MIR_TY_PTR,
  MIR_TY_STRUCT,
  TERM_BR,
  TERM_JMP,
  TY_MIR_F32,
  TY_MIR_F64,
  TY_MIR_I16,
  TY_MIR_I32,
  TY_MIR_I64,
  TY_MIR_I8,
  TY_MIR_U16,
  TY_MIR_U32,
  TY_MIR_U64,
  TY_MIR_U8,
} from "../../ir/mir-types";

export const DEP_NONE: i32 = 0;
export const DEP_EMPTY_LOOP: i32 = 1;
export const DEP_LOOP_INDEPENDENT: i32 = 2;
export const DEP_GCD_DISJOINT: i32 = 3;
export const DEP_BOUNDS_DISJOINT: i32 = 4;
export const DEP_CARRIED: i32 = 5;

export class AffineDepResult {
  dependent: bool;
  reason: i32;
  hasWitness: bool;
  witnessI: i32;
  witnessJ: i32;

  constructor(dependent: bool, reason: i32) {
    this.dependent = dependent;
    this.reason = reason;
    this.hasWitness = false;
    this.witnessI = 0;
    this.witnessJ = 0;
  }
}

function gcdAffine(a: i32, b: i32): i32 {
  let x = -a if a < 0 else a;
  let y = -b if b < 0 else b;
  while (y != 0) {
    let t = x % y;
    x = y;
    y = t;
  }
  return x;
}

// Tests whether c1 * i + d1 == c2 * j + d2 has a solution with i, j in [lo, hi] and i != j.
function hasAffineDependence(
  c1In: i32,
  d1In: i32,
  c2In: i32,
  d2In: i32,
  lo: i32,
  hi: i32,
  hasFiniteBounds: bool
): bool {
  if (hasFiniteBounds) {
    if (lo > hi || lo == hi) return false;
  }
  if (c1In == c2In && d1In == d2In && c1In != 0) return false;

  let rhs = d2In - d1In;
  if (c1In == 0 && c2In == 0) {
    return d1In == d2In;
  }

  let g = gcdAffine(c1In, c2In);
  if (g > 0 && (rhs % g) != 0) return false;

  if (hasFiniteBounds) {
    let minC1 = (c1In as i64) * (lo as i64) if c1In >= 0 else (c1In as i64) * (hi as i64);
    let maxC1 = (c1In as i64) * (hi as i64) if c1In >= 0 else (c1In as i64) * (lo as i64);
    let negC2 = -(c2In as i64);
    let minNegC2 = negC2 * (lo as i64) if negC2 >= 0 else negC2 * (hi as i64);
    let maxNegC2 = negC2 * (hi as i64) if negC2 >= 0 else negC2 * (lo as i64);
    let rhs64 = rhs as i64;
    if (rhs64 < minC1 + minNegC2 || rhs64 > maxC1 + maxNegC2) return false;

    if ((hi as i64) - (lo as i64) <= (256 as i64)) {
      for (let i = lo; i <= hi; i += 1) {
        let val = (c1In as i64) * (i as i64) + (d1In as i64);
        if (c2In == 0) {
          if (val == (d2In as i64)) return true;
        } else {
          let num = val - (d2In as i64);
          let c2_64 = c2In as i64;
          if ((num % c2_64) == (0 as i64)) {
            let j64 = num / c2_64;
            if (j64 >= (lo as i64) && j64 <= (hi as i64) && j64 != (i as i64)) return true;
          }
        }
      }
      return false;
    }
  }
  return true;
}

export function analyzeAffineDependence(
  c1In: i32,
  d1In: i32,
  c2In: i32,
  d2In: i32,
  lo: i32,
  hi: i32,
  hasFiniteBounds: bool
): AffineDepResult {
  let res = new AffineDepResult(false, DEP_NONE);

  if (hasFiniteBounds) {
    if (lo > hi) {
      res.reason = DEP_EMPTY_LOOP;
      return res;
    }
    if (lo == hi) {
      res.reason = DEP_LOOP_INDEPENDENT;
      return res;
    }
  }

  if (c1In == c2In && d1In == d2In && c1In != 0) {
    res.reason = DEP_LOOP_INDEPENDENT;
    return res;
  }

  let rhs = d2In - d1In;
  if (c1In == 0 && c2In == 0) {
    if (d1In != d2In) {
      res.reason = DEP_GCD_DISJOINT;
      return res;
    }
    res.dependent = true;
    res.reason = DEP_CARRIED;
    if (hasFiniteBounds && hi > lo) {
      res.hasWitness = true;
      res.witnessI = lo;
      res.witnessJ = lo + 1;
    }
    return res;
  }

  // 1. GCD test
  let g = gcdAffine(c1In, c2In);
  if (g > 0 && (rhs % g) != 0) {
    res.reason = DEP_GCD_DISJOINT;
    return res;
  }

  // 2. Banerjee interval bounds test
  if (hasFiniteBounds) {
    let minC1 = (c1In as i64) * (lo as i64) if c1In >= 0 else (c1In as i64) * (hi as i64);
    let maxC1 = (c1In as i64) * (hi as i64) if c1In >= 0 else (c1In as i64) * (lo as i64);
    let negC2 = -(c2In as i64);
    let minNegC2 = negC2 * (lo as i64) if negC2 >= 0 else negC2 * (hi as i64);
    let maxNegC2 = negC2 * (hi as i64) if negC2 >= 0 else negC2 * (lo as i64);
    let rhs64 = rhs as i64;
    if (rhs64 < minC1 + minNegC2 || rhs64 > maxC1 + maxNegC2) {
      res.reason = DEP_BOUNDS_DISJOINT;
      return res;
    }

    // 3. Exact bounded witness search
    if ((hi as i64) - (lo as i64) <= (256 as i64)) {
      for (let i = lo; i <= hi; i += 1) {
        let val = (c1In as i64) * (i as i64) + (d1In as i64);
        if (c2In == 0) {
          if (val == (d2In as i64)) {
            res.dependent = true;
            res.reason = DEP_CARRIED;
            res.hasWitness = true;
            res.witnessI = i;
            res.witnessJ = (lo + 1) if i == lo else lo;
            return res;
          }
        } else {
          let num = val - (d2In as i64);
          let c2_64 = c2In as i64;
          if ((num % c2_64) == (0 as i64)) {
            let j64 = num / c2_64;
            if (j64 >= (lo as i64) && j64 <= (hi as i64) && j64 != (i as i64)) {
              res.dependent = true;
              res.reason = DEP_CARRIED;
              res.hasWitness = true;
              res.witnessI = i;
              res.witnessJ = j64 as i32;
              return res;
            }
          }
        }
      }
      res.reason = DEP_BOUNDS_DISJOINT;
      return res;
    }
  }

  // Conservative fallback: potentially dependent
  res.dependent = true;
  res.reason = DEP_CARRIED;
  return res;
}

export class MirLoopDepInfo {
  hdrBlk: i32;
  bodyBlk: i32;
  thenBlk: i32;
  elseBlk: i32;
  mergeBlk: i32;
  latchBlk: i32;
  exitBlk: i32;
  preheaderBlk: i32;
  ivSlotOrParam: i32;
  ivIsParam: bool;
  ivVal: i32;
  ivInitVal: i32;
  boundVal: i32;
  step: i32;
  isCanonical: bool;
  hasCarriedDep: bool;
  hasSameBaseDep: bool;
  needsAliasGuard: bool;
  canParallelize: bool;
  canVectorize: bool;
  elemTy: i32;
  vecWidth: i32;
  accessCount: i32;
  accessCap: i32;
  accBaseVal: i32*;
  accCoeff: i32*;
  accOffset: i32*;
  accInvOffVal: i32*;
  accInvAdd2Val: i32*;
  accInvSubVal: i32*;
  accInvSub2Val: i32*;
  accElemSize: i32*;
  accIsStore: i32*;
  accInstId: i32*;
  accTy: i32*;

  constructor(hdrBlk: i32) {
    this.hdrBlk = hdrBlk;
    this.bodyBlk = -1;
    this.thenBlk = -1;
    this.elseBlk = -1;
    this.mergeBlk = -1;
    this.latchBlk = -1;
    this.exitBlk = -1;
    this.preheaderBlk = -1;
    this.ivSlotOrParam = -1;
    this.ivIsParam = false;
    this.ivVal = -1;
    this.ivInitVal = -1;
    this.boundVal = -1;
    this.step = 0;
    this.isCanonical = false;
    this.hasCarriedDep = false;
    this.hasSameBaseDep = false;
    this.needsAliasGuard = false;
    this.canParallelize = false;
    this.canVectorize = false;
    this.elemTy = -1;
    this.vecWidth = 0;
    this.accessCount = 0;
    this.accessCap = 0;
    this.accBaseVal = 0 as i32*;
    this.accCoeff = 0 as i32*;
    this.accOffset = 0 as i32*;
    this.accInvOffVal = 0 as i32*;
    this.accInvAdd2Val = 0 as i32*;
    this.accInvSubVal = 0 as i32*;
    this.accInvSub2Val = 0 as i32*;
    this.accElemSize = 0 as i32*;
    this.accIsStore = 0 as i32*;
    this.accInstId = 0 as i32*;
    this.accTy = 0 as i32*;
  }

  reset(hdrBlk: i32): void {
    this.hdrBlk = hdrBlk;
    this.bodyBlk = -1;
    this.thenBlk = -1;
    this.elseBlk = -1;
    this.mergeBlk = -1;
    this.latchBlk = -1;
    this.exitBlk = -1;
    this.preheaderBlk = -1;
    this.ivSlotOrParam = -1;
    this.ivIsParam = false;
    this.ivVal = -1;
    this.ivInitVal = -1;
    this.boundVal = -1;
    this.step = 0;
    this.isCanonical = false;
    this.hasCarriedDep = false;
    this.hasSameBaseDep = false;
    this.needsAliasGuard = false;
    this.canParallelize = false;
    this.canVectorize = false;
    this.elemTy = -1;
    this.vecWidth = 0;
    this.accessCount = 0;
  }

  addAccess(baseVal: i32, coeff: i32, off: i32, elemSize: i32, isStore: i32, instId: i32, ty: i32): void {
    this.addAccessWithInv(baseVal, coeff, off, -1, -1, -1, -1, elemSize, isStore, instId, ty);
  }

  addAccessWithInv(
    baseVal: i32,
    coeff: i32,
    off: i32,
    invAdd1: i32,
    invAdd2: i32,
    invSub1: i32,
    invSub2: i32,
    elemSize: i32,
    isStore: i32,
    instId: i32,
    ty: i32
  ): void {
    let idx = this.accessCount;
    if (idx >= this.accessCap) {
      let nc = (this.accessCap * 2) if this.accessCap > 0 else 16;
      unsafe { let nb = alloc((nc as usize) * 4) as i32*;
      let ncf = alloc((nc as usize) * 4) as i32*;
      let no = alloc((nc as usize) * 4) as i32*;
      let nia1 = alloc((nc as usize) * 4) as i32*;
      let nia2 = alloc((nc as usize) * 4) as i32*;
      let nis1 = alloc((nc as usize) * 4) as i32*;
      let nis2 = alloc((nc as usize) * 4) as i32*;
      let nes = alloc((nc as usize) * 4) as i32*;
      let nis = alloc((nc as usize) * 4) as i32*;
      let nid = alloc((nc as usize) * 4) as i32*;
      let nty = alloc((nc as usize) * 4) as i32*;
      for (let i = 0; i < idx; i += 1) {
        nb[i] = this.accBaseVal[i];
        ncf[i] = this.accCoeff[i];
        no[i] = this.accOffset[i];
        nia1[i] = this.accInvOffVal[i];
        nia2[i] = this.accInvAdd2Val[i];
        nis1[i] = this.accInvSubVal[i];
        nis2[i] = this.accInvSub2Val[i];
        nes[i] = this.accElemSize[i];
        nis[i] = this.accIsStore[i];
        nid[i] = this.accInstId[i];
        nty[i] = this.accTy[i];
      }
      this.accBaseVal = nb;
      this.accCoeff = ncf;
      this.accOffset = no;
      this.accInvOffVal = nia1;
      this.accInvAdd2Val = nia2;
      this.accInvSubVal = nis1;
      this.accInvSub2Val = nis2;
      this.accElemSize = nes;
      this.accIsStore = nis;
      this.accInstId = nid;
      this.accTy = nty; }
      this.accessCap = nc;
    }
    unsafe { this.accBaseVal[idx] = baseVal;
    this.accCoeff[idx] = coeff;
    this.accOffset[idx] = off;
    this.accInvOffVal[idx] = invAdd1;
    this.accInvAdd2Val[idx] = invAdd2;
    this.accInvSubVal[idx] = invSub1;
    this.accInvSub2Val[idx] = invSub2;
    this.accElemSize[idx] = elemSize;
    this.accIsStore[idx] = isStore;
    this.accInstId[idx] = instId;
    this.accTy[idx] = ty; }
    this.accessCount = idx + 1;
  }
}

function getConstInt(fn: MirFunc, val: i32, outVal: i32*): bool {
  if (val < 0 || val >= fn.valCount) return false;
  unsafe { let di = fn.valDefInst[val];
  if (di < 0) return false;
  if ((fn.instOp[di] as i32) == MIR_OP_CONST_INT) {
    outVal[0] = fn.instImm64[di] as i32;
    return true;
  } }
  return false;
}

function clearInvTerms(inv: i32*): void {
  unsafe {
    inv[0] = -1;
    inv[1] = -1;
    inv[2] = -1;
    inv[3] = -1;
  }
}

function copyInvTerms(dst: i32*, src: i32*): void {
  unsafe {
    dst[0] = src[0];
    dst[1] = src[1];
    dst[2] = src[2];
    dst[3] = src[3];
  }
}

function hasAnyInvTerms(inv: i32*): bool {
  unsafe {
    return inv[0] >= 0 || inv[1] >= 0 || inv[2] >= 0 || inv[3] >= 0;
  }
}

// Appends a loop-invariant SSA value with sign (+1 or -1) into canonical [add1, add2, sub1, sub2].
// Cancels matching add/sub pairs and sorts each pair ascending. Returns false on capacity overflow.
function pushInvTerm(inv: i32*, val: i32, isNeg: bool): bool {
  if (val < 0) return true;
  unsafe {
    let addOff = 0;
    let subOff = 2;
    if (isNeg) {
      // Cancel against existing positive term if present.
      if (inv[addOff] == val) { inv[addOff] = inv[addOff + 1]; inv[addOff + 1] = -1; return true; }
      if (inv[addOff + 1] == val) { inv[addOff + 1] = -1; return true; }
      if (inv[subOff] < 0) { inv[subOff] = val; return true; }
      if (inv[subOff + 1] < 0) {
        if (val < inv[subOff]) { inv[subOff + 1] = inv[subOff]; inv[subOff] = val; }
        else { inv[subOff + 1] = val; }
        return true;
      }
      return false;
    } else {
      // Cancel against existing negative term if present.
      if (inv[subOff] == val) { inv[subOff] = inv[subOff + 1]; inv[subOff + 1] = -1; return true; }
      if (inv[subOff + 1] == val) { inv[subOff + 1] = -1; return true; }
      if (inv[addOff] < 0) { inv[addOff] = val; return true; }
      if (inv[addOff + 1] < 0) {
        if (val < inv[addOff]) { inv[addOff + 1] = inv[addOff]; inv[addOff] = val; }
        else { inv[addOff + 1] = val; }
        return true;
      }
      return false;
    }
  }
}

function mergeInvTerms(dst: i32*, rhs: i32*, negateRhs: bool): bool {
  unsafe {
    if (rhs[0] >= 0 && !pushInvTerm(dst, rhs[0], negateRhs)) return false;
    if (rhs[1] >= 0 && !pushInvTerm(dst, rhs[1], negateRhs)) return false;
    if (rhs[2] >= 0 && !pushInvTerm(dst, rhs[2], !negateRhs)) return false;
    if (rhs[3] >= 0 && !pushInvTerm(dst, rhs[3], !negateRhs)) return false;
  }
  return true;
}

function isBlkInDepLoop(blk: i32, info: MirLoopDepInfo): bool {
  if (blk < 0) return false;
  return (
    blk == info.hdrBlk || blk == info.bodyBlk || blk == info.latchBlk ||
    (info.thenBlk >= 0 && blk == info.thenBlk) ||
    (info.elseBlk >= 0 && blk == info.elseBlk) ||
    (info.mergeBlk >= 0 && blk == info.mergeBlk)
  );
}

function isValLoopInvForDep(fn: MirFunc, val: i32, info: MirLoopDepInfo): bool {
  if (val < 0 || val >= fn.valCount) return false;
  unsafe {
    let db = fn.valDefBlock[val];
    if (db < 0) return false;
    return !isBlkInDepLoop(db, info);
  }
}

// Extracts affine form `idx = coeff * ivVal + off + (inv[0] + inv[1] - inv[2] - inv[3])`
// into outCoeff[0], outOff[0], and outInv[0..3].
@alloc(ManualScratch)
function extractAffineIdx(
  fn: MirFunc,
  idxVal: i32,
  ivVal: i32,
  depInfo: MirLoopDepInfo,
  outCoeff: i32*,
  outOff: i32*,
  outInv: i32*,
  depth: i32
): bool {
  clearInvTerms(outInv);
  if (depth > 8 || idxVal < 0 || idxVal >= fn.valCount) return false;
  if (idxVal == ivVal) {
    unsafe { outCoeff[0] = 1;
    outOff[0] = 0; }
    return true;
  }
  unsafe { let cBuf = scratchAlloc(4) as i32*;
  if (getConstInt(fn, idxVal, cBuf)) {
    outCoeff[0] = 0;
    outOff[0] = cBuf[0];
    return true;
  }
  // Treat any loop-invariant SSA value (e.g. `row`, `w`, `row - w`, `row + w`) as a single offset term.
  if (isValLoopInvForDep(fn, idxVal, depInfo)) {
    outCoeff[0] = 0;
    outOff[0] = 0;
    outInv[0] = idxVal;
    return true;
  }
  let di = fn.valDefInst[idxVal];
  if (di < 0) return false;
  let op = fn.instOp[di] as i32;
  let ac = fn.instArgCount[di] as i32;
  let as0 = fn.instArgStart[di];
  if (ac != 2) return false;
  let a0 = fn.argPool[as0];
  let a1 = fn.argPool[as0 + 1];
  if (op == MIR_OP_ADD || op == MIR_OP_SUB) {
    let lc = scratchAlloc(4) as i32*;
    let lo = scratchAlloc(4) as i32*;
    let rc = scratchAlloc(4) as i32*;
    let ro = scratchAlloc(4) as i32*;
    let lInv = scratchAlloc(16) as i32*;
    let rInv = scratchAlloc(16) as i32*;
    if (!extractAffineIdx(fn, a0, ivVal, depInfo, lc, lo, lInv, depth + 1)) return false;
    if (!extractAffineIdx(fn, a1, ivVal, depInfo, rc, ro, rInv, depth + 1)) return false;
    copyInvTerms(outInv, lInv);
    if (!mergeInvTerms(outInv, rInv, op == MIR_OP_SUB)) return false;
    if (op == MIR_OP_ADD) {
      outCoeff[0] = lc[0] + rc[0];
      outOff[0] = lo[0] + ro[0];
    } else {
      outCoeff[0] = lc[0] - rc[0];
      outOff[0] = lo[0] - ro[0];
    }
    return true;
  }
  if (op == MIR_OP_MUL) {
    let lc = scratchAlloc(4) as i32*;
    let lo = scratchAlloc(4) as i32*;
    let rc = scratchAlloc(4) as i32*;
    let ro = scratchAlloc(4) as i32*;
    let lInv = scratchAlloc(16) as i32*;
    let rInv = scratchAlloc(16) as i32*;
    if (!extractAffineIdx(fn, a0, ivVal, depInfo, lc, lo, lInv, depth + 1)) return false;
    if (!extractAffineIdx(fn, a1, ivVal, depInfo, rc, ro, rInv, depth + 1)) return false;
    if (lc[0] == 0 && !hasAnyInvTerms(lInv)) {
      if (hasAnyInvTerms(rInv)) {
        if (lo[0] == 1) { copyInvTerms(outInv, rInv); }
        else if (lo[0] == -1) { if (!mergeInvTerms(outInv, rInv, true)) return false; }
        else return false;
      }
      outCoeff[0] = lo[0] * rc[0];
      outOff[0] = lo[0] * ro[0];
      return true;
    }
    if (rc[0] == 0 && !hasAnyInvTerms(rInv)) {
      if (hasAnyInvTerms(lInv)) {
        if (ro[0] == 1) { copyInvTerms(outInv, lInv); }
        else if (ro[0] == -1) { if (!mergeInvTerms(outInv, lInv, true)) return false; }
        else return false;
      }
      outCoeff[0] = ro[0] * lc[0];
      outOff[0] = ro[0] * lo[0];
      return true;
    }
    return false;
  }
  if (op == MIR_OP_SHL) {
    let sc = scratchAlloc(4) as i32*;
    if (getConstInt(fn, a1, sc) && sc[0] >= 0 && sc[0] < 31) {
      let lc = scratchAlloc(4) as i32*;
      let lo = scratchAlloc(4) as i32*;
      let lInv = scratchAlloc(16) as i32*;
      if (!extractAffineIdx(fn, a0, ivVal, depInfo, lc, lo, lInv, depth + 1)) return false;
      if (hasAnyInvTerms(lInv)) {
        if (sc[0] == 0) { copyInvTerms(outInv, lInv); }
        else return false;
      }
      let mul = 1 << sc[0];
      outCoeff[0] = lc[0] * mul;
      outOff[0] = lo[0] * mul;
      return true;
    }
  } }
  return false;
}

// Extracts scaled byte offset `bytes = (coeff * iv + off + inv) * elemSz` for `ADD(base, bytes)`.
@alloc(ManualScratch)
function extractScaledOffset(
  fn: MirFunc,
  offByteVal: i32,
  ivVal: i32,
  depInfo: MirLoopDepInfo,
  defaultElemSz: i32,
  outCoeff: i32*,
  outOff: i32*,
  outInv: i32*,
  depth: i32
): bool {
  clearInvTerms(outInv);
  if (depth > 6 || offByteVal < 0 || offByteVal >= fn.valCount || defaultElemSz <= 0) return false;
  unsafe {
    let cBuf = scratchAlloc(4) as i32*;
    if (getConstInt(fn, offByteVal, cBuf)) {
      if ((cBuf[0] % defaultElemSz) == 0) {
        outCoeff[0] = 0;
        outOff[0] = cBuf[0] / defaultElemSz;
        return true;
      }
      return false;
    }
    let od = fn.valDefInst[offByteVal];
    if (od < 0) return false;
    let oop = fn.instOp[od] as i32;
    let oac = fn.instArgCount[od] as i32;
    let oas = fn.instArgStart[od];
    if (oop == MIR_OP_MUL && oac == 2) {
      let m0 = fn.argPool[oas];
      let m1 = fn.argPool[oas + 1];
      if (getConstInt(fn, m1, cBuf) && cBuf[0] == defaultElemSz) {
        return extractAffineIdx(fn, m0, ivVal, depInfo, outCoeff, outOff, outInv, 0);
      }
      if (getConstInt(fn, m0, cBuf) && cBuf[0] == defaultElemSz) {
        return extractAffineIdx(fn, m1, ivVal, depInfo, outCoeff, outOff, outInv, 0);
      }
      return false;
    }
    if (oop == MIR_OP_SHL && oac == 2) {
      let s0 = fn.argPool[oas];
      let s1 = fn.argPool[oas + 1];
      if (getConstInt(fn, s1, cBuf) && cBuf[0] >= 0 && cBuf[0] < 8 && (1 << cBuf[0]) == defaultElemSz) {
        return extractAffineIdx(fn, s0, ivVal, depInfo, outCoeff, outOff, outInv, 0);
      }
      return false;
    }
    if ((oop == MIR_OP_ADD || oop == MIR_OP_SUB) && oac == 2) {
      let lc = scratchAlloc(4) as i32*;
      let lo = scratchAlloc(4) as i32*;
      let rc = scratchAlloc(4) as i32*;
      let ro = scratchAlloc(4) as i32*;
      let lInv = scratchAlloc(16) as i32*;
      let rInv = scratchAlloc(16) as i32*;
      if (!extractScaledOffset(fn, fn.argPool[oas], ivVal, depInfo, defaultElemSz, lc, lo, lInv, depth + 1)) return false;
      if (!extractScaledOffset(fn, fn.argPool[oas + 1], ivVal, depInfo, defaultElemSz, rc, ro, rInv, depth + 1)) return false;
      copyInvTerms(outInv, lInv);
      if (!mergeInvTerms(outInv, rInv, oop == MIR_OP_SUB)) return false;
      if (oop == MIR_OP_ADD) {
        outCoeff[0] = lc[0] + rc[0];
        outOff[0] = lo[0] + ro[0];
      } else {
        outCoeff[0] = lc[0] - rc[0];
        outOff[0] = lo[0] - ro[0];
      }
      return true;
    }
  }
  return false;
}

// Extracts affine pointer `ptr = base + (coeff * iv + off + inv) * elemSize`.
@alloc(ManualScratch)
function extractAffinePtr(
  fn: MirFunc,
  ptrVal: i32,
  ivVal: i32,
  depInfo: MirLoopDepInfo,
  defaultElemSz: i32,
  outBase: i32*,
  outCoeff: i32*,
  outOff: i32*,
  outInv: i32*,
  outElemSz: i32*
): bool {
  clearInvTerms(outInv);
  if (ptrVal < 0 || ptrVal >= fn.valCount) return false;
  unsafe { let di = fn.valDefInst[ptrVal];
  if (di < 0) return false;
  let op = fn.instOp[di] as i32;
  let ac = fn.instArgCount[di] as i32;
  let as0 = fn.instArgStart[di];
  if (op == MIR_OP_INDEX_ADDR && ac == 2) {
    let base = fn.argPool[as0];
    let idx = fn.argPool[as0 + 1];
    let esz = fn.instExtra[di];
    if (esz <= 0) esz = defaultElemSz;
    if (extractAffineIdx(fn, idx, ivVal, depInfo, outCoeff, outOff, outInv, 0)) {
      outBase[0] = base;
      outElemSz[0] = esz;
      return true;
    }
    return false;
  }
  if ((op == MIR_OP_ADD || op == MIR_OP_SUB) && ac == 2) {
    let a0 = fn.argPool[as0];
    let a1 = fn.argPool[as0 + 1];
    // Handle `ADD(base, scaledBytes)` or `SUB(base, scaledBytes)` where scaledBytes is MUL/SHL or sum of them.
    if (extractScaledOffset(fn, a1, ivVal, depInfo, defaultElemSz, outCoeff, outOff, outInv, 0)) {
      if (op == MIR_OP_SUB) {
        outCoeff[0] = -outCoeff[0];
        outOff[0] = -outOff[0];
        let tmpInv = scratchAlloc(16) as i32*;
        copyInvTerms(tmpInv, outInv);
        clearInvTerms(outInv);
        if (!mergeInvTerms(outInv, tmpInv, true)) return false;
      }
      // If a0 itself is an affine pointer (e.g. `ADD(INDEX_ADDR(base, idx), 8)` or `ADD(ADD(base, rowBytes), xBytes)`), fold it in!
      if (!isValLoopInvForDep(fn, a0, depInfo)) {
        let pBase = scratchAlloc(4) as i32*;
        let pCoeff = scratchAlloc(4) as i32*;
        let pOff = scratchAlloc(4) as i32*;
        let pInv = scratchAlloc(16) as i32*;
        let pEsz = scratchAlloc(4) as i32*;
        if (extractAffinePtr(fn, a0, ivVal, depInfo, defaultElemSz, pBase, pCoeff, pOff, pInv, pEsz) && pEsz[0] == defaultElemSz) {
          if (!mergeInvTerms(pInv, outInv, false)) return false;
          outBase[0] = pBase[0];
          outCoeff[0] = pCoeff[0] + outCoeff[0];
          outOff[0] = pOff[0] + outOff[0];
          copyInvTerms(outInv, pInv);
          outElemSz[0] = pEsz[0];
          return true;
        }
      }
      outBase[0] = a0;
      outElemSz[0] = defaultElemSz;
      return true;
    }
    // Symmetric `ADD(scaledBytes, base)`.
    if (op == MIR_OP_ADD && extractScaledOffset(fn, a0, ivVal, depInfo, defaultElemSz, outCoeff, outOff, outInv, 0)) {
      if (!isValLoopInvForDep(fn, a1, depInfo)) {
        let pBase = scratchAlloc(4) as i32*;
        let pCoeff = scratchAlloc(4) as i32*;
        let pOff = scratchAlloc(4) as i32*;
        let pInv = scratchAlloc(16) as i32*;
        let pEsz = scratchAlloc(4) as i32*;
        if (extractAffinePtr(fn, a1, ivVal, depInfo, defaultElemSz, pBase, pCoeff, pOff, pInv, pEsz) && pEsz[0] == defaultElemSz) {
          if (!mergeInvTerms(pInv, outInv, false)) return false;
          outBase[0] = pBase[0];
          outCoeff[0] = pCoeff[0] + outCoeff[0];
          outOff[0] = pOff[0] + outOff[0];
          copyInvTerms(outInv, pInv);
          outElemSz[0] = pEsz[0];
          return true;
        }
      }
      outBase[0] = a1;
      outElemSz[0] = defaultElemSz;
      return true;
    }
  } }
  return false;
}

function mirElemSizeForTy(ty: i32): i32 {
  if (ty == TY_MIR_I8 || ty == TY_MIR_U8) return 1;
  if (ty == TY_MIR_I16 || ty == TY_MIR_U16) return 2;
  if (ty == TY_MIR_F32 || ty == TY_MIR_I32 || ty == TY_MIR_U32) return 4;
  if (ty == TY_MIR_F64 || ty == TY_MIR_I64 || ty == TY_MIR_U64) return 8;
  return 0;
}

function isVecSupportedElemTy(ty: i32): bool {
  return (
    ty == TY_MIR_F32 || ty == TY_MIR_F64 || ty == TY_MIR_I32 ||
    ty == TY_MIR_U32 || ty == TY_MIR_I8 || ty == TY_MIR_I16 || ty == TY_MIR_I64
  );
}

// Walks a chain of MIR_OP_FIELD_ADDR instructions to find (rootPtr, totalByteOffset, hasFieldAddr).
function resolveFieldAddrRoot(
  fn: MirFunc,
  val: i32,
  outRoot: i32*,
  outOff: i32*,
  outDirectFieldSize: i32*,
  mod: MirModule
): bool {
  let cur = val;
  let totalOff = 0;
  let sawField = false;
  let fieldSz = -1;
  let depth = 0;
  while (depth < 4 && cur >= 0 && cur < fn.valCount) {
    unsafe { let di = fn.valDefInst[cur];
    if (di < 0 || (fn.instOp[di] as i32) != MIR_OP_FIELD_ADDR) break;
    if ((fn.instArgCount[di] as i32) < 1) break;
    let base = fn.argPool[fn.instArgStart[di]];
    let fOff = fn.instExtra[di];
    if (!sawField && base >= 0 && base < fn.valCount) {
      let bTy = fn.valTy[base];
      if (bTy >= 0 && bTy < mod.tyCount && mod.tyKind[bTy] == MIR_TY_PTR) {
        let sTy = mod.tyElem[bTy];
        if (sTy >= 0 && sTy < mod.tyCount && mod.tyKind[sTy] == MIR_TY_STRUCT) {
          let sIdx = mod.tyExtraStart[sTy];
          if (sIdx >= 0 && sIdx < mod.structCount) {
            let fs = mod.structFieldStart[sIdx];
            let fc = mod.structFieldCount[sIdx];
            for (let k = 0; k < fc; k += 1) {
              if (mod.fieldOffset[fs + k] == fOff) {
                fieldSz = mod.fieldSize[fs + k];
                break;
              }
            }
          }
        }
      }
    }
    totalOff += fOff;
    sawField = true;
    cur = base; }
    depth += 1;
  }
  unsafe { outRoot[0] = cur;
  outOff[0] = totalOff;
  outDirectFieldSize[0] = fieldSz; }
  return sawField;
}

@alloc(ManualScratch)
export function areDistinctMirBases(
  mod: MirModule,
  fn: MirFunc,
  b1: i32,
  b2: i32,
  span1Bytes: i32,
  span2Bytes: i32
): bool {
  if (b1 == b2) return false;
  if (b1 < 0 || b1 >= fn.valCount || b2 < 0 || b2 >= fn.valCount) return false;

  let scMark = scratchMark();
  unsafe { let r1Buf = scratchAlloc(4) as i32*;
  let o1Buf = scratchAlloc(4) as i32*;
  let s1Buf = scratchAlloc(4) as i32*;
  let r2Buf = scratchAlloc(4) as i32*;
  let o2Buf = scratchAlloc(4) as i32*;
  let s2Buf = scratchAlloc(4) as i32*;
  let f1 = resolveFieldAddrRoot(fn, b1, r1Buf, o1Buf, s1Buf, mod);
  let f2 = resolveFieldAddrRoot(fn, b2, r2Buf, o2Buf, s2Buf, mod);
  let root1 = r1Buf[0];
  let root2 = r2Buf[0];
  let off1 = o1Buf[0];
  let off2 = o2Buf[0];
  let fSz1 = s1Buf[0];
  let fSz2 = s2Buf[0];
  scratchReset(scMark);

  let d1 = fn.valDefInst[root1];
  let d2 = fn.valDefInst[root2];
  let isSlot1 = d1 >= 0 && (fn.instOp[d1] as i32) == MIR_OP_STACK_SLOT;
  let isSlot2 = d2 >= 0 && (fn.instOp[d2] as i32) == MIR_OP_STACK_SLOT;
  let isParam1 = fn.valIsParam[root1] != 0u8;
  let isParam2 = fn.valIsParam[root2] != 0u8;

  // Distinct local stack allocations never alias each other or incoming pointer parameters.
  if (isSlot1 && isSlot2 && root1 != root2) return true;
  if ((isSlot1 && isParam2) || (isParam1 && isSlot2)) return true;

  // Disjoint struct/object fields on the same base pointer (e.g. this.x[i] vs this.y[i]).
  if (root1 == root2 && (f1 || f2) && off1 != off2) {
    let sz1 = fSz1 if fSz1 > 0 else span1Bytes;
    let sz2 = fSz2 if fSz2 > 0 else span2Bytes;
    if (sz1 > 0 && sz2 > 0) {
      let end1 = (off1 as i64) + (sz1 as i64);
      let end2 = (off2 as i64) + (sz2 as i64);
      if (end1 <= (off2 as i64) || end2 <= (off1 as i64)) return true;
    }
  } }

  // Distinct unknown pointer parameters may alias at runtime — return false so
  // callers either stay conservative or emit a runtime overlap guard.
  return false;
}

export function areDistinctBases(fn: MirFunc, b1: i32, b2: i32): bool {
  if (b1 == b2) return false;
  if (b1 < 0 || b1 >= fn.valCount || b2 < 0 || b2 >= fn.valCount) return false;
  unsafe { let d1 = fn.valDefInst[b1];
  let d2 = fn.valDefInst[b2];
  let s1 = d1 >= 0 && (fn.instOp[d1] as i32) == MIR_OP_STACK_SLOT;
  let s2 = d2 >= 0 && (fn.instOp[d2] as i32) == MIR_OP_STACK_SLOT;
  let p1 = fn.valIsParam[b1] != 0u8;
  let p2 = fn.valIsParam[b2] != 0u8;
  if (s1 && s2) return true;
  if ((s1 && p2) || (p1 && s2)) return true; }
  return false;
}

@alloc(ManualScratch)
export function analyzeMirLoopDependenceInto(mod: MirModule, fn: MirFunc, hdrBlk: i32, info: MirLoopDepInfo): void {
  if (fn.cfgDirty != 0) mirAnalyzeFunc(fn);
  info.reset(hdrBlk);
  if (hdrBlk < 0 || hdrBlk >= fn.blkCount) return;
  unsafe { if (fn.blkLoopHeader[hdrBlk] != hdrBlk) return;
  if (fn.blkTermOp[hdrBlk] != TERM_BR) return;

  let brCond = fn.blkCondVal[hdrBlk];
  if (brCond < 0 || brCond >= fn.valCount) return;
  let condInst = fn.valDefInst[brCond];
  if (condInst < 0 || (fn.instOp[condInst] as i32) != MIR_OP_ICMP) return;
  let cc = fn.instExtra[condInst];
  if (cc != MIR_CC_SLT && cc != MIR_CC_ULT) return;

  let s0 = fn.blkSucc0[hdrBlk];
  let s1 = fn.blkSucc1[hdrBlk];
  if (s0 < 0 || s1 < 0) return;
  if (fn.blkLoopHeader[s0] != hdrBlk || fn.blkLoopHeader[s1] == hdrBlk) return;

  let bodyBlk = s0;
  let exitBlk = s1;
  info.bodyBlk = bodyBlk;
  info.exitBlk = exitBlk;

  // Locate single backedge (straight-line body -> [latch] -> hdr, OR simple diamond
  // body(BR) -> then [+ else] -> merge -> [latch] -> hdr).
  let latchBlk = -1;
  let thenBlk = -1;
  let elseBlk = -1;
  let mergeBlk = -1;
  if (fn.blkTermOp[bodyBlk] == TERM_JMP && fn.blkSucc0[bodyBlk] == hdrBlk) {
    latchBlk = bodyBlk;
  } else if (fn.blkTermOp[bodyBlk] == TERM_JMP) {
    let nxt = fn.blkSucc0[bodyBlk];
    if (nxt >= 0 && nxt != hdrBlk && fn.blkLoopHeader[nxt] == hdrBlk && fn.blkTermOp[nxt] == TERM_JMP && fn.blkSucc0[nxt] == hdrBlk) {
      latchBlk = nxt;
    }
  } else if (fn.blkTermOp[bodyBlk] == TERM_BR) {
    let t0 = fn.blkSucc0[bodyBlk];
    let t1 = fn.blkSucc1[bodyBlk];
    if (
      t0 >= 0 && t1 >= 0 && t0 != hdrBlk && t1 != hdrBlk &&
      fn.blkLoopHeader[t0] == hdrBlk && fn.blkLoopHeader[t1] == hdrBlk
    ) {
      if (fn.blkTermOp[t0] == TERM_JMP && fn.blkSucc0[t0] == t1) {
        // if (cond) { thenBlk } mergeBlk
        thenBlk = t0;
        mergeBlk = t1;
      } else if (fn.blkTermOp[t1] == TERM_JMP && fn.blkSucc0[t1] == t0) {
        // if (!cond) { elseBlk } mergeBlk
        elseBlk = t1;
        mergeBlk = t0;
      } else if (
        fn.blkTermOp[t0] == TERM_JMP && fn.blkTermOp[t1] == TERM_JMP &&
        fn.blkSucc0[t0] == fn.blkSucc0[t1]
      ) {
        let mg = fn.blkSucc0[t0];
        if (mg >= 0 && mg != hdrBlk && fn.blkLoopHeader[mg] == hdrBlk) {
          thenBlk = t0;
          elseBlk = t1;
          mergeBlk = mg;
        }
      }
      if (mergeBlk >= 0) {
        if (fn.blkTermOp[mergeBlk] == TERM_JMP && fn.blkSucc0[mergeBlk] == hdrBlk) {
          latchBlk = mergeBlk;
        } else if (fn.blkTermOp[mergeBlk] == TERM_JMP) {
          let nxt = fn.blkSucc0[mergeBlk];
          if (nxt >= 0 && nxt != hdrBlk && fn.blkLoopHeader[nxt] == hdrBlk && fn.blkTermOp[nxt] == TERM_JMP && fn.blkSucc0[nxt] == hdrBlk) {
            latchBlk = nxt;
          } else {
            mergeBlk = -1;
          }
        } else {
          mergeBlk = -1;
        }
      }
    }
  }
  if (latchBlk < 0) return;
  info.thenBlk = thenBlk;
  info.elseBlk = elseBlk;
  info.mergeBlk = mergeBlk;
  info.latchBlk = latchBlk;

  // Require exactly 2 predecessors to hdr (preheader + latch).
  let pStart = fn.blkPredStart[hdrBlk];
  let pCount = fn.blkPredCount[hdrBlk];
  if (pCount != 2) return;
  let pr0 = fn.preds[pStart];
  let pr1 = fn.preds[pStart + 1];
  let preBlk = -1;
  if (pr0 == latchBlk && pr1 != latchBlk) preBlk = pr1;
  else if (pr1 == latchBlk && pr0 != latchBlk) preBlk = pr0;
  else return;
  info.preheaderBlk = preBlk;

  // Identify induction variable (SSA block-param form preferred, or stack.slot form).
  let ivCmpLhs = fn.argPool[fn.instArgStart[condInst]];
  let boundVal = fn.argPool[fn.instArgStart[condInst] + 1];
  if (ivCmpLhs < 0 || boundVal < 0) return;
  info.boundVal = boundVal;
  info.ivVal = ivCmpLhs;

  // Bound must be defined outside the loop, OR be a loop-invariant FIELD_ADDR load in hdrBlk (e.g. `this.n`).
  let boundDefBlk = fn.valDefBlock[boundVal];
  let boundInLoop = (
    boundDefBlk == hdrBlk || boundDefBlk == bodyBlk || boundDefBlk == latchBlk ||
    (thenBlk >= 0 && boundDefBlk == thenBlk) ||
    (elseBlk >= 0 && boundDefBlk == elseBlk) ||
    (mergeBlk >= 0 && boundDefBlk == mergeBlk)
  );
  if (boundInLoop) {
    let isInvFieldBound = false;
    if (boundDefBlk == hdrBlk) {
      let bdi = fn.valDefInst[boundVal];
      if (bdi >= 0 && ((fn.instOp[bdi] as i32) == MIR_OP_LOAD || (fn.instOp[bdi] as i32) == MIR_OP_ND_LOAD) && (fn.instArgCount[bdi] as i32) >= 1) {
        let bPtr = fn.argPool[fn.instArgStart[bdi]];
        let bpdi = fn.valDefInst[bPtr];
        if (bpdi >= 0 && (fn.instOp[bpdi] as i32) == MIR_OP_FIELD_ADDR) {
          let bpBlk = fn.valDefBlock[bPtr];
          if (
            bpBlk != hdrBlk && bpBlk != bodyBlk && bpBlk != latchBlk &&
            !(thenBlk >= 0 && bpBlk == thenBlk) &&
            !(elseBlk >= 0 && bpBlk == elseBlk) &&
            !(mergeBlk >= 0 && bpBlk == mergeBlk)
          ) {
            isInvFieldBound = true;
          }
        }
      }
    }
    if (!isInvFieldBound) return;
  }

  let scMark = scratchMark();
  let cBuf = scratchAlloc(4) as i32*;
  let hdrParamCount = fn.blkParamCount[hdrBlk];
  let hdrParamStart = fn.blkParamStart[hdrBlk];

  // Case A: SSA block-param IV (post-mem2reg; IV may be at any param index).
  let ivParamIdx = -1;
  for (let pk = 0; pk < hdrParamCount; pk += 1) {
    if (fn.argPool[hdrParamStart + pk] == ivCmpLhs) {
      ivParamIdx = pk;
      break;
    }
  }
  if (ivParamIdx >= 0) {
    if (fn.blkArg0Count[latchBlk] != hdrParamCount) { scratchReset(scMark); return; }
    let ivNext = fn.argPool[fn.blkArg0Start[latchBlk] + ivParamIdx];
    let ni = fn.valDefInst[ivNext];
    if (ni < 0 || (fn.instOp[ni] as i32) != MIR_OP_ADD) { scratchReset(scMark); return; }
    let n0 = fn.argPool[fn.instArgStart[ni]];
    let n1 = fn.argPool[fn.instArgStart[ni] + 1];
    if (n0 == ivCmpLhs && getConstInt(fn, n1, cBuf) && cBuf[0] > 0) {
      info.step = cBuf[0];
    } else if (n1 == ivCmpLhs && getConstInt(fn, n0, cBuf) && cBuf[0] > 0) {
      info.step = cBuf[0];
    } else {
      scratchReset(scMark);
      return;
    }
    info.ivIsParam = true;
    info.ivSlotOrParam = ivParamIdx;
    if (fn.blkTermOp[preBlk] == TERM_JMP && fn.blkSucc0[preBlk] == hdrBlk && fn.blkArg0Count[preBlk] > ivParamIdx) {
      info.ivInitVal = fn.argPool[fn.blkArg0Start[preBlk] + ivParamIdx];
    } else if (fn.blkTermOp[preBlk] == TERM_BR) {
      if (fn.blkSucc0[preBlk] == hdrBlk && fn.blkArg0Count[preBlk] > ivParamIdx) info.ivInitVal = fn.argPool[fn.blkArg0Start[preBlk] + ivParamIdx];
      else if (fn.blkSucc1[preBlk] == hdrBlk && fn.blkArg1Count[preBlk] > ivParamIdx) info.ivInitVal = fn.argPool[fn.blkArg1Start[preBlk] + ivParamIdx];
    }
    info.isCanonical = true;
  } else {
    // Case B: stack.slot IV
    let di = fn.valDefInst[ivCmpLhs];
    if (di < 0 || (fn.instOp[di] as i32) != MIR_OP_STACK_LOAD) { scratchReset(scMark); return; }
    let slot = fn.argPool[fn.instArgStart[di]];
    if (slot < 0) { scratchReset(scMark); return; }
    let stepFound = 0;
    let scanBlk = latchBlk;
    let li = fn.blkFirstInst[scanBlk];
    while (li >= 0) {
      if ((fn.instOp[li] as i32) == MIR_OP_STACK_STORE && fn.argPool[fn.instArgStart[li]] == slot) {
        let sv = fn.argPool[fn.instArgStart[li] + 1];
        let sdi = fn.valDefInst[sv];
        if (sdi >= 0 && (fn.instOp[sdi] as i32) == MIR_OP_ADD) {
          let a0 = fn.argPool[fn.instArgStart[sdi]];
          let a1 = fn.argPool[fn.instArgStart[sdi] + 1];
          if (a0 == ivCmpLhs && getConstInt(fn, a1, cBuf) && cBuf[0] > 0) stepFound = cBuf[0];
          else if (a1 == ivCmpLhs && getConstInt(fn, a0, cBuf) && cBuf[0] > 0) stepFound = cBuf[0];
          else {
            // Allow separate latchBlk reloading the same ivSlot (`r = stack.load ivSlot; n = add r, step`).
            let d0 = fn.valDefInst[a0];
            let d1 = fn.valDefInst[a1];
            let isReload0 = d0 >= 0 && (fn.instOp[d0] as i32) == MIR_OP_STACK_LOAD && fn.argPool[fn.instArgStart[d0]] == slot;
            let isReload1 = d1 >= 0 && (fn.instOp[d1] as i32) == MIR_OP_STACK_LOAD && fn.argPool[fn.instArgStart[d1]] == slot;
            if (isReload0 && getConstInt(fn, a1, cBuf) && cBuf[0] > 0) stepFound = cBuf[0];
            else if (isReload1 && getConstInt(fn, a0, cBuf) && cBuf[0] > 0) stepFound = cBuf[0];
          }
        }
      }
      li = fn.instNext[li];
    }
    if (stepFound <= 0) { scratchReset(scMark); return; }
    info.ivIsParam = false;
    info.ivSlotOrParam = slot;
    info.step = stepFound;
    info.isCanonical = true;
  }

  // Scan body (+ latch if separate) for disallowed ops and affine memory accesses.
  let hasUnsafe = false;
  let hasUnknownStore = false;
  let baseBuf = scratchAlloc(4) as i32*;
  let coeffBuf = scratchAlloc(4) as i32*;
  let offBuf = scratchAlloc(4) as i32*;
  let invBuf = scratchAlloc(16) as i32*;
  let eszBuf = scratchAlloc(4) as i32*;
  let vecElemTy = -1;
  let unitStrideAll = true;
  let hasAnyMem = false;

  for (let pass = 0; pass < 5; pass += 1) {
    let bid = -1;
    if (pass == 0) bid = bodyBlk;
    else if (pass == 1) bid = thenBlk;
    else if (pass == 2) bid = elseBlk;
    else if (pass == 3) bid = mergeBlk;
    else bid = latchBlk;
    if (bid < 0) continue;
    if (pass == 4 && (bid == bodyBlk || bid == mergeBlk)) continue;
    let ii = fn.blkFirstInst[bid];
    while (ii >= 0) {
      let op = fn.instOp[ii] as i32;
      if (
        op == MIR_OP_CALL || op == MIR_OP_CALL_INDIRECT || op == MIR_OP_BUILTIN ||
        op == MIR_OP_ATOMIC_LOAD || op == MIR_OP_ATOMIC_STORE || op == MIR_OP_ATOMIC_RMW ||
        op == MIR_OP_ATOMIC_CAS || op == MIR_OP_FENCE || op == MIR_OP_BARRIER ||
        op == MIR_OP_SUBGROUP_OP || op == MIR_OP_MEM_COPY || op == MIR_OP_MEM_FILL ||
        op == MIR_OP_MEM_GROW || op == MIR_OP_MEM_ZEROIZE || op == MIR_OP_GLOBAL_STORE
      ) {
        hasUnsafe = true;
      } else if (op == MIR_OP_LOAD || op == MIR_OP_ND_LOAD) {
        let ty = fn.instTy[ii];
        let ptrV = fn.argPool[fn.instArgStart[ii]];
        // Allow loop-invariant pointer-field loads (e.g. `this.x` / `this.y` in struct methods).
        let isInvFieldPtrLoad = false;
        if (ty >= 0 && ty < mod.tyCount && mod.tyKind[ty] == MIR_TY_PTR && ptrV >= 0 && ptrV < fn.valCount) {
          let pdi = fn.valDefInst[ptrV];
          if (pdi >= 0 && (fn.instOp[pdi] as i32) == MIR_OP_FIELD_ADDR) {
            let pBlk = fn.valDefBlock[ptrV];
            if (
              pBlk != hdrBlk && pBlk != bodyBlk && pBlk != latchBlk &&
              !(thenBlk >= 0 && pBlk == thenBlk) &&
              !(elseBlk >= 0 && pBlk == elseBlk) &&
              !(mergeBlk >= 0 && pBlk == mergeBlk)
            ) {
              isInvFieldPtrLoad = true;
            }
          }
        }
        if (isInvFieldPtrLoad) {
          ii = fn.instNext[ii];
          continue;
        }
        hasAnyMem = true;
        let esz = mirElemSizeForTy(ty);
        if (esz > 0 && extractAffinePtr(fn, ptrV, info.ivVal, info, esz, baseBuf, coeffBuf, offBuf, invBuf, eszBuf)) {
          info.addAccessWithInv(baseBuf[0], coeffBuf[0], offBuf[0], invBuf[0], invBuf[1], invBuf[2], invBuf[3], eszBuf[0], 0, ii, ty);
          if (coeffBuf[0] != 1) unitStrideAll = false;
          if (vecElemTy < 0) vecElemTy = ty;
          else if (vecElemTy != ty) vecElemTy = -2;
        } else {
          hasUnsafe = true;
        }
      } else if (op == MIR_OP_STORE || op == MIR_OP_ND_STORE) {
        hasAnyMem = true;
        let ptrV = fn.argPool[fn.instArgStart[ii]];
        let valV = fn.argPool[fn.instArgStart[ii] + 1];
        let ty = fn.valTy[valV];
        let esz = mirElemSizeForTy(ty);
        if (esz > 0 && extractAffinePtr(fn, ptrV, info.ivVal, info, esz, baseBuf, coeffBuf, offBuf, invBuf, eszBuf)) {
          info.addAccessWithInv(baseBuf[0], coeffBuf[0], offBuf[0], invBuf[0], invBuf[1], invBuf[2], invBuf[3], eszBuf[0], 1, ii, ty);
          if (coeffBuf[0] != 1) unitStrideAll = false;
          if (vecElemTy < 0) vecElemTy = ty;
          else if (vecElemTy != ty) vecElemTy = -2;
        } else {
          hasUnknownStore = true;
        }
      }
      ii = fn.instNext[ii];
    }
  }

  if (hasUnsafe || hasUnknownStore) {
    info.hasCarriedDep = true;
    scratchReset(scMark);
    return;
  }

  // Pairwise dependence checks (store-vs-store, store-vs-load)
  let initBuf = scratchAlloc(4) as i32*;
  let bndBuf = scratchAlloc(4) as i32*;
  let hasFin = false;
  let lo = 0;
  let hi = 0;
  if (info.ivInitVal >= 0 && getConstInt(fn, info.ivInitVal, initBuf) && getConstInt(fn, info.boundVal, bndBuf)) {
    lo = initBuf[0];
    hi = bndBuf[0] - 1;
    hasFin = true;
  }

  for (let i = 0; i < info.accessCount; i += 1) {
    if (info.accIsStore[i] == 0) continue;
    let iHasInv = (
      info.accInvOffVal[i] >= 0 || info.accInvAdd2Val[i] >= 0 ||
      info.accInvSubVal[i] >= 0 || info.accInvSub2Val[i] >= 0
    );
    for (let j = 0; j < info.accessCount; j += 1) {
      if (i == j) continue;
      let b1 = info.accBaseVal[i];
      let b2 = info.accBaseVal[j];
      let jHasInv = (
        info.accInvOffVal[j] >= 0 || info.accInvAdd2Val[j] >= 0 ||
        info.accInvSubVal[j] >= 0 || info.accInvSub2Val[j] >= 0
      );
      if (!iHasInv && !jHasInv && info.accOffset[i] == 0 && info.accOffset[j] == 0) {
        let span1 = (hi - lo + 1) * info.accElemSize[i] if (hasFin && hi >= lo && info.accCoeff[i] == 1) else 0;
        let span2 = (hi - lo + 1) * info.accElemSize[j] if (hasFin && hi >= lo && info.accCoeff[j] == 1) else 0;
        if (areDistinctMirBases(mod, fn, b1, b2, span1, span2)) continue;
      }
      if (b1 != b2) {
        info.hasCarriedDep = true;
        info.needsAliasGuard = true;
        continue;
      }
      let sameInv = (
        info.accInvOffVal[i] == info.accInvOffVal[j] &&
        info.accInvAdd2Val[i] == info.accInvAdd2Val[j] &&
        info.accInvSubVal[i] == info.accInvSubVal[j] &&
        info.accInvSub2Val[i] == info.accInvSub2Val[j]
      );
      if (!sameInv) {
        info.hasCarriedDep = true;
        info.hasSameBaseDep = true;
        break;
      }
      if (
        hasAffineDependence(
          info.accCoeff[i], info.accOffset[i],
          info.accCoeff[j], info.accOffset[j],
          lo, hi, hasFin
        )
      ) {
        info.hasCarriedDep = true;
        info.hasSameBaseDep = true;
        break;
      }
    }
    if (info.hasSameBaseDep) break;
  }

  info.canParallelize = info.isCanonical && !info.hasCarriedDep && hasAnyMem;
  if (
    info.isCanonical && !info.hasSameBaseDep && hasAnyMem &&
    info.step == 1 && unitStrideAll && isVecSupportedElemTy(vecElemTy)
  ) {
    info.elemTy = vecElemTy;
    if (vecElemTy == TY_MIR_I8) info.vecWidth = 16;
    else if (vecElemTy == TY_MIR_I16) info.vecWidth = 8;
    else if (vecElemTy == TY_MIR_F64 || vecElemTy == TY_MIR_I64) info.vecWidth = 2;
    else info.vecWidth = 4;
    info.canVectorize = true;
  }
  scratchReset(scMark); }
}

@alloc(ManualScratch)
export function analyzeMirLoopDependence(mod: MirModule, fn: MirFunc, hdrBlk: i32): MirLoopDepInfo {
  let info = new MirLoopDepInfo(hdrBlk);
  analyzeMirLoopDependenceInto(mod, fn, hdrBlk, info);
  return info;
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// CPU SIMD Loop Auto-Vectorizer on Canonical SoA MIR.
// Vectorizes canonical unit-stride counted loops for:
//   - f32 (VF=4, vec<f32,4>)
//   - f64 (VF=2, vec<f64,2>)
//   - i32 (VF=4, vec<i32,4>)
// Supports both SSA block-param IVs (post-mem2reg) and stack-slot IVs with
// optional 1-block step latches (as emitted by HIR NodeKind.For lowering),
// optional single associative sum reductions (VEC_HADD), loop-invariant scalar
// splats, O(1) preheader runtime non-overlap alias guards for pointer params,
// and exact scalar tail fallback into the original loop header. Zero generics.
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { MirFunc, MirModule } from "../../ir/mir";
import { f64ToBits, MirBuilder } from "../../ir/mir-builder";
import { mirAnalyzeFunc } from "../../ir/mir-cfg";
import {
  CAST_PTRTOINT,
  MIR_CC_SGE,
  MIR_CC_SLT,
  MIR_CC_UGE,
  MIR_CC_ULE,
  MIR_OP_ADD,
  MIR_OP_AND,
  MIR_OP_CAST,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_FADD,
  MIR_OP_FDIV,
  MIR_OP_FMA,
  MIR_OP_FMUL,
  MIR_OP_FSUB,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LOAD,
  MIR_OP_MUL,
  MIR_OP_ND_LOAD,
  MIR_OP_ND_STORE,
  MIR_OP_SHL,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  MIR_OP_SUB,
  MIR_OP_VEC_OP,
  TERM_BR,
  TERM_JMP,
  TY_MIR_BOOL,
  TY_MIR_F32,
  TY_MIR_F32X4,
  TY_MIR_F64,
  TY_MIR_F64X2,
  TY_MIR_I32,
  TY_MIR_I32X4,
  TY_MIR_VOID,
  VEC_ADD,
  VEC_DIV,
  VEC_FMA,
  VEC_HADD,
  VEC_LOAD_128,
  VEC_MUL,
  VEC_SPLAT,
  VEC_STORE_128,
  VEC_SUB,
} from "../../ir/mir-types";
import { analyzeMirLoopDependenceInto, MirLoopDepInfo } from "./mir-dependence";

let gVecDepInfo: MirLoopDepInfo? = null;

function acquireVecDepInfo(hdrBlk: i32): MirLoopDepInfo {
  let existing = gVecDepInfo;
  if (existing != null) return existing;
  let created = new MirLoopDepInfo(hdrBlk);
  gVecDepInfo = created;
  return created;
}

function vecTyForElem(elemTy: i32): i32 {
  if (elemTy == TY_MIR_F32) return TY_MIR_F32X4;
  if (elemTy == TY_MIR_F64) return TY_MIR_F64X2;
  if (elemTy == TY_MIR_I32) return TY_MIR_I32X4;
  return -1;
}

function vecArithSubOp(op: i32, elemTy: i32): i32 {
  if (elemTy == TY_MIR_F32 || elemTy == TY_MIR_F64) {
    if (op == MIR_OP_FADD) return VEC_ADD;
    if (op == MIR_OP_FSUB) return VEC_SUB;
    if (op == MIR_OP_FMUL) return VEC_MUL;
    if (op == MIR_OP_FDIV) return VEC_DIV;
    if (op == MIR_OP_FMA) return VEC_FMA;
    return -1;
  }
  if (elemTy == TY_MIR_I32) {
    if (op == MIR_OP_ADD) return VEC_ADD;
    if (op == MIR_OP_SUB) return VEC_SUB;
    if (op == MIR_OP_MUL) return VEC_MUL;
    return -1;
  }
  return -1;
}

function valIsInLoop(fn: MirFunc, val: i32, hdrBlk: i32, bodyBlk: i32, latchBlk: i32): bool {
  if (val < 0 || val >= fn.valCount) return false;
  let db = fn.valDefBlock[val];
  return db == hdrBlk || db == bodyBlk || db == latchBlk;
}

function isAddrCalcInst(fn: MirFunc, ii: i32, ivVal: i32, elemSz: i32): bool {
  let op = fn.instOp[ii] as i32;
  if (op == MIR_OP_INDEX_ADDR) return true;
  if (op == MIR_OP_MUL || op == MIR_OP_SHL) {
    let ac = fn.instArgCount[ii] as i32;
    if (ac == 2) {
      let a0 = fn.argPool[fn.instArgStart[ii]];
      let a1 = fn.argPool[fn.instArgStart[ii] + 1];
      if (a0 == ivVal) {
        let d1 = fn.valDefInst[a1];
        if (d1 >= 0 && (fn.instOp[d1] as i32) == MIR_OP_CONST_INT) {
          let cv = fn.instImm64[d1] as i32;
          if (op == MIR_OP_MUL && cv == elemSz) return true;
          if (op == MIR_OP_SHL && cv >= 0 && cv < 8 && (1 << cv) == elemSz) return true;
        }
      }
    }
  }
  if (op == MIR_OP_ADD && (fn.instArgCount[ii] as i32) == 2) {
    let a1 = fn.argPool[fn.instArgStart[ii] + 1];
    let d1 = fn.valDefInst[a1];
    if (d1 >= 0) {
      let oop = fn.instOp[d1] as i32;
      if ((oop == MIR_OP_MUL || oop == MIR_OP_SHL) && isAddrCalcInst(fn, d1, ivVal, elemSz)) return true;
    }
  }
  return false;
}

function hasExternalUse(fn: MirFunc, val: i32, hdrBlk: i32, bodyBlk: i32, latchBlk: i32): bool {
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    if (bi == hdrBlk || bi == bodyBlk || bi == latchBlk) continue;
    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      let ac = fn.instArgCount[ii] as i32;
      let as0 = fn.instArgStart[ii];
      for (let k = 0; k < ac; k += 1) {
        if (fn.argPool[as0 + k] == val) return true;
      }
      ii = fn.instNext[ii];
    }
    let top = fn.blkTermOp[bi];
    if (top == TERM_BR || top == TERM_JMP) {
      let a0s = fn.blkArg0Start[bi];
      for (let k = 0; k < fn.blkArg0Count[bi]; k += 1) {
        if (fn.argPool[a0s + k] == val) return true;
      }
      let a1s = fn.blkArg1Start[bi];
      for (let k = 0; k < fn.blkArg1Count[bi]; k += 1) {
        if (fn.argPool[a1s + k] == val) return true;
      }
    }
    if (fn.blkCondVal[bi] == val || fn.blkRetVal[bi] == val) return true;
  }
  return false;
}

function countUsesInBlock(fn: MirFunc, blk: i32, val: i32): i32 {
  let cnt = 0;
  let ii = fn.blkFirstInst[blk];
  while (ii >= 0) {
    let ac = fn.instArgCount[ii] as i32;
    let as0 = fn.instArgStart[ii];
    for (let k = 0; k < ac; k += 1) {
      if (fn.argPool[as0 + k] == val) cnt += 1;
    }
    ii = fn.instNext[ii];
  }
  return cnt;
}

function isDistinctStackSlots(fn: MirFunc, b1: i32, b2: i32): bool {
  if (b1 == b2 || b1 < 0 || b1 >= fn.valCount || b2 < 0 || b2 >= fn.valCount) return false;
  let d1 = fn.valDefInst[b1];
  let d2 = fn.valDefInst[b2];
  return (
    d1 >= 0 && d2 >= 0 &&
    (fn.instOp[d1] as i32) == MIR_OP_STACK_SLOT &&
    (fn.instOp[d2] as i32) == MIR_OP_STACK_SLOT
  );
}

function isValidVecOperand(
  fn: MirFunc,
  av: i32,
  elemTy: i32,
  elemSz: i32,
  ivVal: i32,
  accVal: i32,
  hdrBlk: i32,
  bodyBlk: i32,
  latchBlk: i32
): bool {
  if (av < 0 || av >= fn.valCount) return false;
  if (av == ivVal) return false;
  if (fn.valTy[av] != elemTy) return false;
  if (av == accVal) return true;
  if (!valIsInLoop(fn, av, hdrBlk, bodyBlk, latchBlk)) return true;
  if (fn.valDefBlock[av] != bodyBlk) return false;
  let d = fn.valDefInst[av];
  if (d < 0) return false;
  if (isAddrCalcInst(fn, d, ivVal, elemSz)) return false;
  let dop = fn.instOp[d] as i32;
  return (
    dop == MIR_OP_CONST_INT ||
    dop == MIR_OP_CONST_FLOAT ||
    dop == MIR_OP_LOAD ||
    dop == MIR_OP_ND_LOAD ||
    vecArithSubOp(dop, elemTy) >= 0
  );
}

@alloc(ManualScratch)
function tryVectorizeLoop(mod: MirModule, fn: MirFunc, hdrBlk: i32): bool {
  let dep = acquireVecDepInfo(hdrBlk);
  analyzeMirLoopDependenceInto(mod, fn, hdrBlk, dep);
  if (!dep.canVectorize) return false;

  let bodyBlk = dep.bodyBlk;
  let latchBlk = dep.latchBlk;
  let preBlk = dep.preheaderBlk;
  if (bodyBlk < 0 || latchBlk < 0 || preBlk < 0) return false;
  let hasSepLatch = latchBlk != bodyBlk;
  let regId = fn.blkRegionId[hdrBlk];
  if (fn.blkRegionId[bodyBlk] != regId || fn.blkRegionId[latchBlk] != regId || fn.blkRegionId[preBlk] != regId) {
    return false;
  }

  let elemTy = dep.elemTy;
  let vecTy = vecTyForElem(elemTy);
  let vf = dep.vecWidth;
  if (vecTy < 0 || (vf != 2 && vf != 4)) return false;
  let elemSz = 8 if elemTy == TY_MIR_F64 else 4;
  let addOp = MIR_OP_ADD if elemTy == TY_MIR_I32 else MIR_OP_FADD;

  let hdrCondInst = fn.valDefInst[fn.blkCondVal[hdrBlk]];
  if (hdrCondInst < 0 || (fn.instOp[hdrCondInst] as i32) != MIR_OP_ICMP) return false;
  let cmpCc = fn.instExtra[hdrCondInst];
  let geCc = MIR_CC_SGE if cmpCc == MIR_CC_SLT else MIR_CC_UGE;

  let boundVal = dep.boundVal;
  let ivVal = dep.ivVal;
  if (boundVal < 0 || ivVal < 0) return false;

  let preIsSucc0 = fn.blkSucc0[preBlk] == hdrBlk;
  let preIsSucc1 = fn.blkTermOp[preBlk] == TERM_BR && fn.blkSucc1[preBlk] == hdrBlk;
  if (preIsSucc0 == preIsSucc1) return false;

  let isParamIv = dep.ivIsParam;
  let ivSlot = -1;
  let ivLoadInst = -1;
  let ivInit = -1;
  let ivNext = -1;
  let ivIncInst = -1;
  let ivStoreInst = -1;

  let hasReduce = false;
  let accSlot = -1;
  let accLoadInst = -1;
  let accStoreInst = -1;
  let accVal = -1;
  let accInit = -1;
  let accNext = -1;
  let accUpdInst = -1;
  let accOtherArg = -1;

  if (isParamIv) {
    if (hasSepLatch) return false;
    let hdrParamCount = fn.blkParamCount[hdrBlk];
    if (hdrParamCount != 1 && hdrParamCount != 2) return false;
    ivInit = dep.ivInitVal;
    if (ivInit < 0) return false;

    let hi = fn.blkFirstInst[hdrBlk];
    while (hi >= 0) {
      let hop = fn.instOp[hi] as i32;
      if (hi != hdrCondInst && hop != MIR_OP_CONST_INT && hop != MIR_OP_CONST_FLOAT) return false;
      hi = fn.instNext[hi];
    }

    ivNext = fn.argPool[fn.blkArg0Start[bodyBlk]];
    ivIncInst = fn.valDefInst[ivNext];
    if (ivIncInst < 0) return false;

    if (hdrParamCount == 2) {
      hasReduce = true;
      accVal = fn.argPool[fn.blkParamStart[hdrBlk] + 1];
      if (fn.valTy[accVal] != elemTy) return false;
      if (preIsSucc0) {
        if (fn.blkArg0Count[preBlk] != 2) return false;
        accInit = fn.argPool[fn.blkArg0Start[preBlk] + 1];
      } else {
        if (fn.blkArg1Count[preBlk] != 2) return false;
        accInit = fn.argPool[fn.blkArg1Start[preBlk] + 1];
      }
      if (accInit < 0) return false;
      accNext = fn.argPool[fn.blkArg0Start[bodyBlk] + 1];
      accUpdInst = fn.valDefInst[accNext];
      if (accUpdInst < 0 || (fn.instOp[accUpdInst] as i32) != addOp) return false;
      let u0 = fn.argPool[fn.instArgStart[accUpdInst]];
      let u1 = fn.argPool[fn.instArgStart[accUpdInst] + 1];
      if (u0 == accVal && u1 != accVal) accOtherArg = u1;
      else if (u1 == accVal && u0 != accVal) accOtherArg = u0;
      else return false;
    }
  } else {
    // Stack-slot IV (HIR NodeKind.For lowering).
    if (fn.blkParamCount[hdrBlk] != 0) return false;
    if (hasSepLatch && fn.blkParamCount[latchBlk] != 0) return false;
    ivSlot = dep.ivSlotOrParam;
    if (ivSlot < 0) return false;
    ivLoadInst = fn.valDefInst[ivVal];
    if (ivLoadInst < 0 || (fn.instOp[ivLoadInst] as i32) != MIR_OP_STACK_LOAD) return false;

    let hi = fn.blkFirstInst[hdrBlk];
    while (hi >= 0) {
      let hop = fn.instOp[hi] as i32;
      if (hi != hdrCondInst && hi != ivLoadInst && hop != MIR_OP_CONST_INT && hop != MIR_OP_CONST_FLOAT) {
        return false;
      }
      hi = fn.instNext[hi];
    }

    // Locate ivStoreInst (and ivIncInst) in latchBlk (or bodyBlk if same block).
    let li = fn.blkFirstInst[latchBlk];
    while (li >= 0) {
      let lop = fn.instOp[li] as i32;
      if (lop == MIR_OP_STACK_STORE && fn.argPool[fn.instArgStart[li]] == ivSlot) {
        if (ivStoreInst >= 0) return false;
        ivStoreInst = li;
        ivNext = fn.argPool[fn.instArgStart[li] + 1];
        ivIncInst = fn.valDefInst[ivNext];
      } else if (hasSepLatch && lop != MIR_OP_CONST_INT && lop != MIR_OP_CONST_FLOAT) {
        // In a separate latch block, only allow ivIncInst + ivStoreInst + pure consts.
        let lDst = fn.instDstVal[li];
        let isIvAdd = lop == MIR_OP_ADD && lDst >= 0;
        if (!isIvAdd) return false;
      }
      li = fn.instNext[li];
    }
    if (ivStoreInst < 0 || ivIncInst < 0) return false;
    if (hasSepLatch && fn.instBlockId[ivIncInst] == latchBlk) {
      let lc = fn.blkFirstInst[latchBlk];
      while (lc >= 0) {
        let lcop = fn.instOp[lc] as i32;
        if (lc != ivStoreInst && lc != ivIncInst && lcop != MIR_OP_CONST_INT && lcop != MIR_OP_CONST_FLOAT) {
          return false;
        }
        lc = fn.instNext[lc];
      }
    } else if (hasSepLatch) {
      let lc = fn.blkFirstInst[latchBlk];
      while (lc >= 0) {
        let lcop = fn.instOp[lc] as i32;
        if (lc != ivStoreInst && lcop != MIR_OP_CONST_INT && lcop != MIR_OP_CONST_FLOAT) return false;
        lc = fn.instNext[lc];
      }
    }
  }

  // Ensure ivVal itself does not escape outside the loop.
  if (hasExternalUse(fn, ivVal, hdrBlk, bodyBlk, latchBlk)) return false;

  // Validate every instruction in bodyBlk (and discover optional stack-slot reduction).
  let hasVecStore = false;
  let bi = fn.blkFirstInst[bodyBlk];
  while (bi >= 0) {
    let op = fn.instOp[bi] as i32;
    let dst = fn.instDstVal[bi];
    if (bi == ivIncInst || bi == ivStoreInst) {
      bi = fn.instNext[bi];
      continue;
    }
    if (op == MIR_OP_CONST_INT || op == MIR_OP_CONST_FLOAT) {
      bi = fn.instNext[bi];
      continue;
    }
    if (op == MIR_OP_STACK_LOAD) {
      if (isParamIv) return false;
      let sl = fn.argPool[fn.instArgStart[bi]];
      if (sl == ivSlot || fn.instTy[bi] != elemTy) return false;
      if (accSlot >= 0 && accSlot != sl) return false;
      if (accLoadInst >= 0) return false;
      accSlot = sl;
      accLoadInst = bi;
      accVal = dst;
      hasReduce = true;
      bi = fn.instNext[bi];
      continue;
    }
    if (op == MIR_OP_STACK_STORE) {
      if (isParamIv) return false;
      let sl = fn.argPool[fn.instArgStart[bi]];
      if (sl == ivSlot) return false;
      if (accSlot >= 0 && accSlot != sl) return false;
      if (accStoreInst >= 0) return false;
      accSlot = sl;
      accStoreInst = bi;
      accNext = fn.argPool[fn.instArgStart[bi] + 1];
      accUpdInst = fn.valDefInst[accNext];
      bi = fn.instNext[bi];
      continue;
    }
    if (dst >= 0 && dst != ivNext && dst != accNext && hasExternalUse(fn, dst, hdrBlk, bodyBlk, latchBlk)) {
      return false;
    }
    if (isAddrCalcInst(fn, bi, ivVal, elemSz)) {
      bi = fn.instNext[bi];
      continue;
    }
    if (op == MIR_OP_LOAD || op == MIR_OP_ND_LOAD) {
      if (fn.instTy[bi] != elemTy) return false;
    } else if (op == MIR_OP_STORE || op == MIR_OP_ND_STORE) {
      let stVal = fn.argPool[fn.instArgStart[bi] + 1];
      if (!isValidVecOperand(fn, stVal, elemTy, elemSz, ivVal, accVal, hdrBlk, bodyBlk, latchBlk)) {
        return false;
      }
      hasVecStore = true;
    } else if (vecArithSubOp(op, elemTy) >= 0) {
      if (fn.instTy[bi] != elemTy) return false;
      let ac = fn.instArgCount[bi] as i32;
      let as0 = fn.instArgStart[bi];
      for (let k = 0; k < ac; k += 1) {
        let av = fn.argPool[as0 + k];
        if (!isValidVecOperand(fn, av, elemTy, elemSz, ivVal, accVal, hdrBlk, bodyBlk, latchBlk)) {
          return false;
        }
      }
    } else {
      return false;
    }
    bi = fn.instNext[bi];
  }

  // Validate stack-slot reduction shape if present.
  if (!isParamIv && hasReduce) {
    if (accSlot < 0 || accLoadInst < 0 || accStoreInst < 0 || accUpdInst < 0) return false;
    if (fn.instBlockId[accUpdInst] != bodyBlk) return false;
    if ((fn.instOp[accUpdInst] as i32) != addOp) return false;
    let u0 = fn.argPool[fn.instArgStart[accUpdInst]];
    let u1 = fn.argPool[fn.instArgStart[accUpdInst] + 1];
    if (u0 == accVal && u1 != accVal) accOtherArg = u1;
    else if (u1 == accVal && u0 != accVal) accOtherArg = u0;
    else return false;
    if (countUsesInBlock(fn, bodyBlk, accVal) != 1) return false;
    if (hasExternalUse(fn, accVal, hdrBlk, bodyBlk, latchBlk)) return false;
  }

  if (!hasVecStore && !hasReduce) return false;

  // Collect runtime non-overlap alias pairs for store-vs-other distinct pointer params (max 4).
  let aliasA = scratchAlloc(4 * 4) as i32*;
  let aliasB = scratchAlloc(4 * 4) as i32*;
  let aliasCount = 0;
  if (hasVecStore) {
    for (let i = 0; i < dep.accessCount; i += 1) {
      if (dep.accIsStore[i] == 0) continue;
      for (let j = 0; j < dep.accessCount; j += 1) {
        if (i == j) continue;
        let b1 = dep.accBaseVal[i];
        let b2 = dep.accBaseVal[j];
        if (b1 == b2 || isDistinctStackSlots(fn, b1, b2)) continue;
        let loB = b1 if b1 < b2 else b2;
        let hiB = b2 if b1 < b2 else b1;
        let dup = false;
        for (let k = 0; k < aliasCount; k += 1) {
          if (aliasA[k] == loB && aliasB[k] == hiB) { dup = true; break; }
        }
        if (!dup) {
          if (aliasCount >= 4) return false;
          aliasA[aliasCount] = loB;
          aliasB[aliasCount] = hiB;
          aliasCount += 1;
        }
      }
    }
  }

  // Build vectorized preheader, (optional alias-check blocks), header, body, and exit blocks.
  let bld = new MirBuilder(mod, fn);
  let vecPre = bld.addBlock(regId);
  let vecHdr = bld.addBlock(regId);
  let vecBody = bld.addBlock(regId);
  let vecExit = bld.addBlock(regId);
  let aliasFallback = -1;
  if (aliasCount > 0) aliasFallback = bld.addBlock(regId);

  // Redirect preBlk edge from hdrBlk -> vecPre.
  if (preIsSucc0) {
    fn.blkSucc0[preBlk] = vecPre;
    fn.blkArg0Count[preBlk] = 0;
  } else {
    fn.blkSucc1[preBlk] = vecPre;
    fn.blkArg1Count[preBlk] = 0;
  }

  let origValCount = fn.valCount;
  let valVecMap = scratchAlloc(((origValCount + 1) as usize) * 4) as i32*;
  for (let i = 0; i <= origValCount; i += 1) valVecMap[i] = -1;

  // vecPre: compute ivStart, optional runtime alias guard, splat invariants, jump to vecHdr.
  bld.positionAtBlock(vecPre);
  let ivStart = ivInit if isParamIv else bld.appendInst1(MIR_OP_STACK_LOAD, fn.valTy[ivVal], 0, 0, 0 as i64, 0, ivSlot);
  let vfConst = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, vf as i64, 0);
  let zeroVec = -1;
  if (hasReduce) {
    let zScalar = bld.appendInst0(
      MIR_OP_CONST_INT if elemTy == TY_MIR_I32 else MIR_OP_CONST_FLOAT,
      elemTy,
      0,
      0,
      0 as i64 if elemTy == TY_MIR_I32 else f64ToBits(0.0),
      0
    );
    zeroVec = bld.appendInst1(MIR_OP_VEC_OP, vecTy, 0, VEC_SPLAT, 0 as i64, 0, zScalar);
  }

  // Pre-splat loop-invariant scalar operands.
  let preCheck = fn.blkFirstInst[bodyBlk];
  while (preCheck >= 0) {
    let op = fn.instOp[preCheck] as i32;
    let isArith = vecArithSubOp(op, elemTy) >= 0;
    let isSt = op == MIR_OP_STORE || op == MIR_OP_ND_STORE;
    if ((isArith && preCheck != ivIncInst) || isSt) {
      let ac = fn.instArgCount[preCheck] as i32;
      let as0 = fn.instArgStart[preCheck];
      let startK = 1 if isSt else 0;
      for (let k = startK; k < ac; k += 1) {
        let av = fn.argPool[as0 + k];
        if (
          av >= 0 && av < origValCount &&
          av != accVal &&
          !valIsInLoop(fn, av, hdrBlk, bodyBlk, latchBlk) &&
          fn.valTy[av] == elemTy &&
          valVecMap[av] < 0
        ) {
          valVecMap[av] = bld.appendInst1(MIR_OP_VEC_OP, vecTy, 0, VEC_SPLAT, 0 as i64, 0, av);
        }
      }
    }
    preCheck = fn.instNext[preCheck];
  }

  if (aliasCount > 0) {
    let remTrip = bld.appendInst2(MIR_OP_SUB, fn.valTy[ivVal], 0, 0, 0 as i64, 0, boundVal, ivStart);
    let maxTrips = bld.appendInst0(MIR_OP_CONST_INT, fn.valTy[ivVal], 0, 0, 268435455 as i64, 0);
    let szConst = bld.appendInst0(MIR_OP_CONST_INT, fn.valTy[ivVal], 0, 0, elemSz as i64, 0);
    let safeTrips = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, remTrip, maxTrips);
    let remBytes = bld.appendInst2(MIR_OP_MUL, fn.valTy[ivVal], 0, 0, 0 as i64, 0, remTrip, szConst);
    let allOk = safeTrips;
    for (let k = 0; k < aliasCount; k += 1) {
      let aInt = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_PTRTOINT, 0 as i64, 0, aliasA[k]);
      let bInt = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_PTRTOINT, 0 as i64, 0, aliasB[k]);
      let d1 = bld.appendInst2(MIR_OP_SUB, TY_MIR_I32, 0, 0, 0 as i64, 0, aInt, bInt);
      let d2 = bld.appendInst2(MIR_OP_SUB, TY_MIR_I32, 0, 0, 0 as i64, 0, bInt, aInt);
      let c1 = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_UGE, 0 as i64, 0, d1, remBytes);
      let c2 = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_UGE, 0 as i64, 0, d2, remBytes);
      let pairOk = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, c1, c2);
      allOk = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, allOk, pairOk);
    }
    let vpArgs = fn.argCount;
    fn.pushArg(ivStart);
    if (hasReduce) fn.pushArg(zeroVec);
    bld.setTermBr(vecPre, allOk, vecHdr, vpArgs, 2 if hasReduce else 1, aliasFallback, 0, 0);

    bld.positionAtBlock(aliasFallback);
    if (isParamIv) {
      let fbArgs = fn.argCount;
      fn.pushArg(ivInit);
      if (hasReduce) fn.pushArg(accInit);
      bld.setTermJmp(aliasFallback, hdrBlk, fbArgs, 2 if hasReduce else 1);
    } else {
      bld.setTermJmp(aliasFallback, hdrBlk, 0, 0);
    }
  } else {
    let vpArgs = fn.argCount;
    fn.pushArg(ivStart);
    if (hasReduce) fn.pushArg(zeroVec);
    bld.setTermJmp(vecPre, vecHdr, vpArgs, 2 if hasReduce else 1);
  }

  // vecHdr params: ivVec[, accVec]
  let ivVec = bld.addBlockParam(vecHdr, fn.valTy[ivVal]);
  let accVec = bld.addBlockParam(vecHdr, vecTy) if hasReduce else -1;
  valVecMap[ivVal] = ivVec;
  if (hasReduce) valVecMap[accVal] = accVec;

  bld.positionAtBlock(vecHdr);
  let rem = bld.appendInst2(MIR_OP_SUB, fn.valTy[ivVal], 0, 0, 0 as i64, 0, boundVal, ivVec);
  let vCond = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, geCc, 0 as i64, 0, rem, vfConst);
  bld.setTermBr(vecHdr, vCond, vecBody, 0, 0, vecExit, 0, 0);

  // vecBody: emit vectorized clone of bodyBlk.
  bld.positionAtBlock(vecBody);
  let accVecNext = accVec;
  let bi2 = fn.blkFirstInst[bodyBlk];
  while (bi2 >= 0) {
    let op = fn.instOp[bi2] as i32;
    let dst = fn.instDstVal[bi2];
    let locId = fn.getInstLocId(bi2);
    let ac = fn.instArgCount[bi2] as i32;
    let as0 = fn.instArgStart[bi2];
    if (bi2 == ivIncInst || bi2 == ivStoreInst || bi2 == accLoadInst || bi2 == accStoreInst) {
      bi2 = fn.instNext[bi2];
      continue;
    }
    if (op == MIR_OP_CONST_INT || op == MIR_OP_CONST_FLOAT) {
      let cTy = fn.instTy[bi2];
      let cVal = bld.appendInst0(op, cTy, fn.instFlags[bi2] as i32, fn.instExtra[bi2], fn.instImm64[bi2], locId);
      if (dst >= 0 && dst < origValCount) {
        if (cTy == elemTy) {
          valVecMap[dst] = bld.appendInst1(MIR_OP_VEC_OP, vecTy, 0, VEC_SPLAT, 0 as i64, locId, cVal);
        } else {
          valVecMap[dst] = cVal;
        }
      }
      bi2 = fn.instNext[bi2];
      continue;
    }
    if (isAddrCalcInst(fn, bi2, ivVal, elemSz)) {
      let a0 = fn.argPool[as0];
      let a1 = fn.argPool[as0 + 1];
      let ma0 = valVecMap[a0] if (a0 >= 0 && a0 < origValCount && valVecMap[a0] >= 0) else a0;
      let ma1 = valVecMap[a1] if (a1 >= 0 && a1 < origValCount && valVecMap[a1] >= 0) else a1;
      let nv = bld.appendInst2(op, fn.instTy[bi2], fn.instFlags[bi2] as i32, fn.instExtra[bi2], fn.instImm64[bi2], locId, ma0, ma1);
      if (dst >= 0 && dst < origValCount) valVecMap[dst] = nv;
      bi2 = fn.instNext[bi2];
      continue;
    }
    if (op == MIR_OP_LOAD || op == MIR_OP_ND_LOAD) {
      let ptrV = fn.argPool[as0];
      let mPtr = valVecMap[ptrV] if (ptrV >= 0 && ptrV < origValCount && valVecMap[ptrV] >= 0) else ptrV;
      let vl = bld.appendInst1(MIR_OP_VEC_OP, vecTy, 0, VEC_LOAD_128, 0 as i64, locId, mPtr);
      if (dst >= 0 && dst < origValCount) valVecMap[dst] = vl;
      bi2 = fn.instNext[bi2];
      continue;
    }
    if (op == MIR_OP_STORE || op == MIR_OP_ND_STORE) {
      let ptrV = fn.argPool[as0];
      let valV = fn.argPool[as0 + 1];
      let mPtr = valVecMap[ptrV] if (ptrV >= 0 && ptrV < origValCount && valVecMap[ptrV] >= 0) else ptrV;
      let mVal = valVecMap[valV] if (valV >= 0 && valV < origValCount && valVecMap[valV] >= 0) else valV;
      bld.appendInst2(MIR_OP_VEC_OP, TY_MIR_VOID, 0, VEC_STORE_128, 0 as i64, locId, mPtr, mVal);
      bi2 = fn.instNext[bi2];
      continue;
    }
    let vSub = vecArithSubOp(op, elemTy);
    if (vSub >= 0) {
      if (bi2 == accUpdInst) {
        let vrhs = valVecMap[accOtherArg] if (accOtherArg >= 0 && accOtherArg < origValCount && valVecMap[accOtherArg] >= 0) else accOtherArg;
        accVecNext = bld.appendInst2(MIR_OP_VEC_OP, vecTy, 0, VEC_ADD, 0 as i64, locId, accVec, vrhs);
      } else if (ac == 2) {
        let x0 = fn.argPool[as0];
        let x1 = fn.argPool[as0 + 1];
        let mx0 = valVecMap[x0] if (x0 >= 0 && x0 < origValCount && valVecMap[x0] >= 0) else x0;
        let mx1 = valVecMap[x1] if (x1 >= 0 && x1 < origValCount && valVecMap[x1] >= 0) else x1;
        let vr = bld.appendInst2(MIR_OP_VEC_OP, vecTy, 0, vSub, 0 as i64, locId, mx0, mx1);
        if (dst >= 0 && dst < origValCount) valVecMap[dst] = vr;
      } else if (ac == 3) {
        let x0 = fn.argPool[as0];
        let x1 = fn.argPool[as0 + 1];
        let x2 = fn.argPool[as0 + 2];
        let mx0 = valVecMap[x0] if (x0 >= 0 && x0 < origValCount && valVecMap[x0] >= 0) else x0;
        let mx1 = valVecMap[x1] if (x1 >= 0 && x1 < origValCount && valVecMap[x1] >= 0) else x1;
        let mx2 = valVecMap[x2] if (x2 >= 0 && x2 < origValCount && valVecMap[x2] >= 0) else x2;
        let vr = bld.appendInst3(MIR_OP_VEC_OP, vecTy, 0, vSub, 0 as i64, locId, mx0, mx1, mx2);
        if (dst >= 0 && dst < origValCount) valVecMap[dst] = vr;
      }
    }
    bi2 = fn.instNext[bi2];
  }

  let ivVecNext = bld.appendInst2(MIR_OP_ADD, fn.valTy[ivVal], 0, 0, 0 as i64, 0, ivVec, vfConst);
  let vbArgs = fn.argCount;
  fn.pushArg(ivVecNext);
  if (hasReduce) fn.pushArg(accVecNext);
  bld.setTermJmp(vecBody, vecHdr, vbArgs, 2 if hasReduce else 1);

  // vecExit: horizontally reduce accumulator (if any), write back IV/acc slots if stack-slot form,
  // and jump to original scalar tail loop header.
  bld.positionAtBlock(vecExit);
  if (isParamIv) {
    let accMid = -1;
    if (hasReduce) {
      let hsum = bld.appendInst1(MIR_OP_VEC_OP, elemTy, 0, VEC_HADD, 0 as i64, 0, accVec);
      accMid = bld.appendInst2(addOp, elemTy, 0, 0, 0 as i64, 0, accInit, hsum);
    }
    let veArgs = fn.argCount;
    fn.pushArg(ivVec);
    if (hasReduce) fn.pushArg(accMid);
    bld.setTermJmp(vecExit, hdrBlk, veArgs, 2 if hasReduce else 1);
  } else {
    bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, ivSlot, ivVec);
    if (hasReduce) {
      let curAcc = bld.appendInst1(MIR_OP_STACK_LOAD, elemTy, 0, 0, 0 as i64, 0, accSlot);
      let hsum = bld.appendInst1(MIR_OP_VEC_OP, elemTy, 0, VEC_HADD, 0 as i64, 0, accVec);
      let accMid = bld.appendInst2(addOp, elemTy, 0, 0, 0 as i64, 0, curAcc, hsum);
      bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, accSlot, accMid);
    }
    bld.setTermJmp(vecExit, hdrBlk, 0, 0);
  }

  fn.cfgDirty = 1;
  mirAnalyzeFunc(fn);
  return true;
}

@alloc(ManualScratch)
export function mirRunVectorize(mod: MirModule, fn: MirFunc): i32 {
  if (fn.blkCount <= 0) return 0;
  if (fn.cfgDirty != 0) mirAnalyzeFunc(fn);

  let scMark = scratchMark();
  let origBlkCount = fn.blkCount;
  let vectorized = 0;
  let headers = scratchAlloc(((origBlkCount + 1) as usize) * 4) as i32*;
  let hCount = 0;
  for (let bi = 0; bi < origBlkCount; bi += 1) {
    if (fn.blkLoopHeader[bi] == bi) {
      headers[hCount] = bi;
      hCount += 1;
    }
  }
  for (let hi = 0; hi < hCount; hi += 1) {
    if (tryVectorizeLoop(mod, fn, headers[hi])) {
      vectorized += 1;
    }
  }
  scratchReset(scMark);
  return vectorized;
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// 6502 SSA Backend Emitter (Eligibility Pre-Check, RPO Linear Scan, and 6502 Machine Code Emission).
import { alloc } from "../../stage0/arena";
import {
  isPtrType,
  TY_BOOL,
  TY_F32,
  TY_F64,
  TY_I16,
  TY_I32,
  TY_I64,
  TY_I8,
  TY_U16,
  TY_U32,
  TY_U64,
  TY_U8,
  TY_USIZE,
  TY_VOID,
} from "../../stage0/checker";
import {
  BUILTIN_HOST_EXIT,
  BUILTIN_HOST_PRINT,
  CC_EQ,
  CC_GE,
  CC_GT,
  CC_LE,
  CC_LT,
  CC_NE,
  IF_DEAD,
  OP_ADD,
  OP_AND,
  OP_ASHR,
  OP_BLK_PARAM,
  OP_CALL,
  OP_CMP,
  OP_CONST_F64,
  OP_CONST_I64,
  OP_COPY,
  OP_FADD,
  OP_FCMP,
  OP_FDIV,
  OP_FMA,
  OP_FMUL,
  OP_FNEG,
  OP_FSUB,
  OP_FTOI,
  OP_ITOF,
  OP_LOAD,
  OP_LOAD_GLOBAL,
  OP_LNOT,
  OP_MUL,
  OP_NEG,
  OP_NOP,
  OP_NOT,
  OP_OR,
  OP_PARAM,
  OP_SDIV,
  OP_SEXT,
  OP_SHL,
  OP_SREM,
  OP_STORE,
  OP_STORE_GLOBAL,
  OP_STR_ADDR,
  OP_SUB,
  OP_VEC_ADD,
  OP_VEC_HADD,
  OP_VEC_LOAD,
  OP_XOR,
  SsaBlock,
  SsaFunc,
  SsaInst,
  TERM_BR,
  TERM_JMP,
  TERM_NONE,
  TERM_RET,
  VF_CONST,
  ssaBlockPtr,
  ssaComputeDomTree,
  ssaComputeRpoAndPreds,
  ssaDominates,
  ssaInstPtr,
} from "../../src/ir/ssa-ir";
import {
  addMFixup,
  addMStrFixup,
  BR_BEQ,
  BR_BNE,
  BR_BPL,
  mAdcZp,
  mAddZp16Imm,
  mAslZp,
  mBranch,
  mByte,
  mClc,
  mEorImm,
  mEorZp,
  mIny,
  mJmpAbs,
  mJsrAbs,
  mLdaAbs,
  mLdaImm,
  mLdaIndY,
  mLdaZp,
  mLdyImm,
  mLen,
  mLongBranch,
  mMovImm32,
  mMovZp16,
  mMovZp32,
  mOraZp,
  mPatchRel8,
  mPatchU16,
  mPop16,
  mPush16,
  mPush32,
  mRolZp,
  mRts,
  mStaAbs,
  mStaIndY,
  mStaZp,
  mSubZp16Imm,
  mAndZp,
  ZP_OFF_FP,
  ZP_OFF_PTR0,
  ZP_OFF_R0,
  ZP_OFF_R1,
  ZP_OFF_R3,
  ZP_OFF_SP,
} from "./asm";
import { MosState } from "./codegen";
import { MosRuntime } from "./runtime";

// Maximum 32-bit local frame slots whose offsets fit in 8-bit Y-indexed [FP + slot*4] (62*4 = 248 <= 252).
const MAX_SSA_SLOTS: i32 = 63;

// Sentinel in pcSrc indicating the value was saved into the ZP scratch slot (R3).
const SCRATCH_ZP_SRC: i32 = -2;

struct MosSsaCtx {
  st: MosState;
  b: usize;
  rt: MosRuntime;
  f: SsaFunc;
  valSlot: ptr<i32>;
  numSlots: i32;
  localBytes: i32;
  blkOffsets: ptr<i32>;
  jmpPatches: ptr<i32>;
  jmpTargets: ptr<i32>;
  jmpPatchCount: i32;
  jmpPatchCap: i32;
  epiPatches: ptr<i32>;
  epiPatchCount: i32;
  epiPatchCap: i32;
  pcDst: ptr<i32>;
  pcSrc: ptr<i32>;
  pcConstDst: ptr<i32>;
  pcConstImm: ptr<i32>;
  pcCap: i32;
}

@unsafe
function zpSp(st: MosState): i32 { return st.zpBase + ZP_OFF_SP; }

@unsafe
function zpFp(st: MosState): i32 { return st.zpBase + ZP_OFF_FP; }

@unsafe
function zpR0(st: MosState): i32 { return st.zpBase + ZP_OFF_R0; }

@unsafe
function zpR1(st: MosState): i32 { return st.zpBase + ZP_OFF_R1; }

@unsafe
function zpR3(st: MosState): i32 { return st.zpBase + ZP_OFF_R3; }

@unsafe
function zpPtr0(st: MosState): i32 { return st.zpBase + ZP_OFF_PTR0; }

@unsafe
function isDisallowed64OrFloatTy(ty: i32): bool {
  return ty == TY_I64 || ty == TY_U64 || ty == TY_F64 || ty == TY_F32;
}

@unsafe
function isUnsigned32Ty(ty: i32): bool {
  return ty == TY_U8 || ty == TY_U16 || ty == TY_U32 || ty == TY_USIZE || ty == TY_BOOL || isPtrType(ty);
}

@unsafe
function isConstI64Val(f: SsaFunc, v: i32): bool {
  if (v < 0 || v >= f.valCount) return false;
  if ((f.valFlagsPtr[v] & VF_CONST) == 0) return false;
  let ty: i32 = f.valTypePtr[v];
  return !isDisallowed64OrFloatTy(ty);
}

@unsafe
function isSupportedOp6502(op: i32): bool {
  if (op == OP_NOP || op == OP_CONST_I64 || op == OP_STR_ADDR || op == OP_PARAM || op == OP_BLK_PARAM || op == OP_COPY) {
    return true;
  }
  if (op >= OP_ADD && op <= OP_LNOT) return true;
  if (op == OP_CMP || op == OP_SELECT || op == OP_SEXT) return true;
  if (op == OP_LOAD || op == OP_STORE || op == OP_LOAD_GLOBAL || op == OP_STORE_GLOBAL) return true;
  if (op == OP_CALL) return true;
  return false;
}

// ---------- 1. Eligibility Pre-Check ----------

@unsafe
function isEligibleSsa6502(f: SsaFunc): bool {
  if (f.blockCount <= 0 || f.rpoCount <= 0) return false;
  if (isDisallowed64OrFloatTy(f.retType)) return false;

  for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
    let bId: i32 = f.rpoPtr[ri];
    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));

    if (
      blk.termOp != TERM_JMP &&
      blk.termOp != TERM_BR &&
      blk.termOp != TERM_RET &&
      blk.termOp != TERM_NONE
    ) {
      return false;
    }

    for (let pi: i32 = 0; pi < blk.paramCount; pi++) {
      let pv: i32 = f.blockParamsPtr[blk.paramStart + pi];
      if (pv >= 0 && pv < f.valCount && isDisallowed64OrFloatTy(f.valTypePtr[pv])) {
        return false;
      }
    }

    let iid: i32 = blk.firstInst;
    while (iid >= 0) {
      let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, iid));
      let nextIid: i32 = inst.nextInst;
      let op: i32 = inst.op;

      if (op != OP_NOP && (inst.flags & IF_DEAD) == 0) {
        if (op == OP_CONST_F64 || (op >= OP_FADD && op <= OP_FNEG) || op == OP_FCMP || op == OP_ITOF || op == OP_FTOI) {
          return false;
        }
        if (op >= OP_VEC_LOAD && op <= OP_VEC_HADD) {
          return false;
        }
        if (!isSupportedOp6502(op)) {
          return false;
        }
        if (isDisallowed64OrFloatTy(inst.ty)) {
          return false;
        }
        if (op == OP_LOAD || op == OP_STORE) {
          let memTy: i32 = (inst.aux & 65535) != 0 ? (inst.aux & 65535) : inst.ty;
          if (isDisallowed64OrFloatTy(memTy)) return false;
        }
        if (op == OP_SEXT) {
          if (isDisallowed64OrFloatTy(inst.aux)) return false;
        }
        if (op == OP_CALL) {
          let argc: i32 = inst.arg1;
          let fnIdx: i32 = inst.aux;
          if (argc < 0 || argc > 4) return false;
          if (fnIdx < 0 && fnIdx != BUILTIN_HOST_PRINT && fnIdx != BUILTIN_HOST_EXIT) {
            return false;
          }
          for (let ai: i32 = 0; ai < argc; ai++) {
            let av: i32 = f.callArgsPtr[inst.arg0 + ai];
            if (av >= 0 && av < f.valCount && isDisallowed64OrFloatTy(f.valTypePtr[av])) {
              return false;
            }
          }
        } else {
          if (inst.arg0 >= 0 && inst.arg0 < f.valCount && isDisallowed64OrFloatTy(f.valTypePtr[inst.arg0])) return false;
          if (inst.arg1 >= 0 && inst.arg1 < f.valCount && isDisallowed64OrFloatTy(f.valTypePtr[inst.arg1])) return false;
          if (inst.arg2 >= 0 && inst.arg2 < f.valCount && isDisallowed64OrFloatTy(f.valTypePtr[inst.arg2])) return false;
          if (inst.dstVal >= 0 && inst.dstVal < f.valCount && inst.ty != TY_VOID && isDisallowed64OrFloatTy(f.valTypePtr[inst.dstVal])) {
            return false;
          }
        }
      }
      iid = nextIid;
    }
  }
  return true;
}

// ---------- 2. RPO Linear Scan Slot Allocation ----------

@unsafe
function recordUse(valStart: ptr<i32>, valEnd: ptr<i32>, valCount: i32, v: i32, pos: i32): void {
  if (v < 0 || v >= valCount) return;
  if (valStart[v] < 0 || pos < valStart[v]) valStart[v] = pos;
  if (pos > valEnd[v]) valEnd[v] = pos;
}

@unsafe
function recordDef(valStart: ptr<i32>, valEnd: ptr<i32>, valCount: i32, v: i32, pos: i32, minEnd: i32): void {
  if (v < 0 || v >= valCount) return;
  if (valStart[v] < 0 || pos < valStart[v]) valStart[v] = pos;
  if (minEnd > valEnd[v]) valEnd[v] = minEnd;
}

@unsafe
function intervalLess(a: i32, b: i32, valStart: ptr<i32>, isParamVal: ptr<i32>): bool {
  let sa: i32 = valStart[a];
  let sb: i32 = valStart[b];
  if (sa != sb) return sa < sb;
  let pa: i32 = isParamVal[a];
  let pb: i32 = isParamVal[b];
  if (pa != pb) return pa > pb;
  return a < b;
}

@unsafe
function siftDown(order: ptr<i32>, root: i32, len: i32, valStart: ptr<i32>, isParamVal: ptr<i32>): void {
  let cur: i32 = root;
  while (true) {
    let left: i32 = cur * 2 + 1;
    if (left >= len) break;
    let largest: i32 = cur;
    if (intervalLess(order[largest], order[left], valStart, isParamVal)) {
      largest = left;
    }
    let right: i32 = left + 1;
    if (right < len && intervalLess(order[largest], order[right], valStart, isParamVal)) {
      largest = right;
    }
    if (largest == cur) break;
    let tmp: i32 = order[cur];
    order[cur] = order[largest];
    order[largest] = tmp;
    cur = largest;
  }
}

@unsafe
function sortIntervals(order: ptr<i32>, len: i32, valStart: ptr<i32>, isParamVal: ptr<i32>): void {
  if (len <= 1) return;
  let i: i32 = (len >> 1) - 1;
  while (i >= 0) {
    siftDown(order, i, len, valStart, isParamVal);
    i -= 1;
  }
  let end: i32 = len - 1;
  while (end > 0) {
    let tmp: i32 = order[0];
    order[0] = order[end];
    order[end] = tmp;
    siftDown(order, 0, end, valStart, isParamVal);
    end -= 1;
  }
}

@unsafe
function allocateSsaSlots(f: SsaFunc, ssaFnPtr: usize, valSlot: ptr<i32>): i32 {
  let valCount: i32 = f.valCount;
  for (let v: i32 = 0; v < valCount; v++) {
    valSlot[v] = -1;
  }
  if (valCount <= 0) return 0;

  let nBlocks: i32 = f.blockCount;
  let blkStartPos: ptr<i32> = alloc(nBlocks * 4) as ptr<i32>;
  let blkEndPos: ptr<i32> = alloc(nBlocks * 4) as ptr<i32>;
  for (let b: i32 = 0; b < nBlocks; b++) {
    blkStartPos[b] = -1;
    blkEndPos[b] = -1;
  }

  let valStart: ptr<i32> = alloc(valCount * 4) as ptr<i32>;
  let valEnd: ptr<i32> = alloc(valCount * 4) as ptr<i32>;
  let isParamVal: ptr<i32> = alloc(valCount * 4) as ptr<i32>;
  for (let v: i32 = 0; v < valCount; v++) {
    valStart[v] = -1;
    valEnd[v] = -1;
    isParamVal[v] = 0;
  }

  let curPos: i32 = 0;
  for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
    let bId: i32 = f.rpoPtr[ri];
    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));
    let bStart: i32 = curPos;
    blkStartPos[bId] = bStart;

    for (let pi: i32 = 0; pi < blk.paramCount; pi++) {
      let pv: i32 = f.blockParamsPtr[blk.paramStart + pi];
      if (pv >= 0 && pv < valCount) {
        recordDef(valStart, valEnd, valCount, pv, bStart, bStart + 1);
        isParamVal[pv] = 1;
      }
    }

    let iid: i32 = blk.firstInst;
    while (iid >= 0) {
      let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, iid));
      let nextIid: i32 = inst.nextInst;
      if (inst.op != OP_NOP && (inst.flags & IF_DEAD) == 0) {
        let pos: i32 = curPos;
        if (inst.op == OP_PARAM || inst.op == OP_BLK_PARAM) {
          let dst: i32 = inst.dstVal;
          recordDef(valStart, valEnd, valCount, dst, bStart, bStart + 1);
          if (dst >= 0 && dst < valCount) isParamVal[dst] = 1;
        } else if (inst.op == OP_CONST_I64 && isConstI64Val(f, inst.dstVal)) {
          // Constants are materialized on demand without consuming a local frame slot.
        } else {
          if (inst.op == OP_CALL) {
            for (let ai: i32 = 0; ai < inst.arg1; ai++) {
              let av: i32 = f.callArgsPtr[inst.arg0 + ai];
              if (!isConstI64Val(f, av)) recordUse(valStart, valEnd, valCount, av, pos);
            }
            if (inst.dstVal >= 0 && inst.dstVal < valCount && inst.ty != TY_VOID) {
              recordDef(valStart, valEnd, valCount, inst.dstVal, pos, pos);
            }
          } else {
            if (!isConstI64Val(f, inst.arg0)) recordUse(valStart, valEnd, valCount, inst.arg0, pos);
            if (!isConstI64Val(f, inst.arg1)) recordUse(valStart, valEnd, valCount, inst.arg1, pos);
            if (!isConstI64Val(f, inst.arg2)) recordUse(valStart, valEnd, valCount, inst.arg2, pos);
            if (inst.dstVal >= 0 && inst.dstVal < valCount) {
              recordDef(valStart, valEnd, valCount, inst.dstVal, pos, pos);
            }
          }
        }
        curPos += 2;
      }
      iid = nextIid;
    }

    let termPos: i32 = curPos;
    blkEndPos[bId] = termPos;
    if (blk.termOp == TERM_BR) {
      if (!isConstI64Val(f, blk.condVal)) recordUse(valStart, valEnd, valCount, blk.condVal, termPos);
      for (let i: i32 = 0; i < blk.jmpArg0Count; i++) {
        let av: i32 = f.jmpArgsPtr[blk.jmpArg0Start + i];
        if (!isConstI64Val(f, av)) recordUse(valStart, valEnd, valCount, av, termPos);
      }
      for (let i: i32 = 0; i < blk.jmpArg1Count; i++) {
        let av: i32 = f.jmpArgsPtr[blk.jmpArg1Start + i];
        if (!isConstI64Val(f, av)) recordUse(valStart, valEnd, valCount, av, termPos);
      }
    } else if (blk.termOp == TERM_JMP) {
      for (let i: i32 = 0; i < blk.jmpArg0Count; i++) {
        let av: i32 = f.jmpArgsPtr[blk.jmpArg0Start + i];
        if (!isConstI64Val(f, av)) recordUse(valStart, valEnd, valCount, av, termPos);
      }
    } else if (blk.termOp == TERM_RET) {
      if (blk.retVal >= 0 && blk.retVal < valCount && !isConstI64Val(f, blk.retVal)) {
        recordUse(valStart, valEnd, valCount, blk.retVal, termPos);
      }
    }
    curPos += 2;
  }

  // Extend live intervals across loop bodies (backedge u -> h where h dominates u)
  let work: ptr<i32> = alloc(nBlocks * 4) as ptr<i32>;
  let inLoop: ptr<i32> = alloc(nBlocks * 4) as ptr<i32>;
  for (let hi: i32 = 0; hi < f.rpoCount; hi++) {
    let h: i32 = f.rpoPtr[hi];
    let hBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, h));
    let hasBackedge: bool = false;
    for (let i: i32 = 0; i < nBlocks; i++) inLoop[i] = 0;
    let wp: i32 = 0;

    for (let pi: i32 = 0; pi < hBlk.predCount; pi++) {
      let u: i32 = f.predsPtr[hBlk.predStart + pi];
      if (ssaDominates(ssaFnPtr, h, u)) {
        hasBackedge = true;
        if (inLoop[u] == 0) {
          inLoop[u] = 1;
          work[wp] = u;
          wp += 1;
        }
      }
    }
    if (!hasBackedge) continue;

    inLoop[h] = 1;
    while (wp > 0) {
      wp -= 1;
      let cur: i32 = work[wp];
      if (cur == h) continue;
      let cBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, cur));
      for (let pi: i32 = 0; pi < cBlk.predCount; pi++) {
        let p: i32 = f.predsPtr[cBlk.predStart + pi];
        if (inLoop[p] == 0 && f.rpoPosPtr[p] >= 0) {
          inLoop[p] = 1;
          work[wp] = p;
          wp += 1;
        }
      }
    }

    let loopStartPos: i32 = blkStartPos[h];
    let loopEndPos: i32 = blkEndPos[h];
    for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
      let b: i32 = f.rpoPtr[ri];
      if (inLoop[b] != 0 && blkEndPos[b] > loopEndPos) {
        loopEndPos = blkEndPos[b];
      }
    }
    for (let v: i32 = 0; v < valCount; v++) {
      if (valStart[v] >= 0 && valStart[v] < loopStartPos && valEnd[v] >= loopStartPos && valEnd[v] <= loopEndPos) {
        valEnd[v] = loopEndPos + 1;
      }
    }
  }

  let order: ptr<i32> = alloc(valCount * 4) as ptr<i32>;
  let ordLen: i32 = 0;
  for (let v: i32 = 0; v < valCount; v++) {
    if (valStart[v] >= 0 && !isConstI64Val(f, v)) {
      order[ordLen] = v;
      ordLen += 1;
    }
  }
  sortIntervals(order, ordLen, valStart, isParamVal);

  let active: ptr<i32> = alloc(MAX_SSA_SLOTS * 4) as ptr<i32>;
  let activeCnt: i32 = 0;
  let slotBusy: ptr<i32> = alloc(MAX_SSA_SLOTS * 4) as ptr<i32>;
  for (let s: i32 = 0; s < MAX_SSA_SLOTS; s++) slotBusy[s] = 0;

  let maxSlotUsed: i32 = -1;
  for (let oi: i32 = 0; oi < ordLen; oi++) {
    let v: i32 = order[oi];
    let curStart: i32 = valStart[v];

    // Expire intervals ending at or before curStart
    let ai: i32 = 0;
    while (ai < activeCnt) {
      let av: i32 = active[ai];
      if (valEnd[av] <= curStart) {
        let freed: i32 = valSlot[av];
        if (freed >= 0 && freed < MAX_SSA_SLOTS) slotBusy[freed] = 0;
        activeCnt -= 1;
        active[ai] = active[activeCnt];
      } else {
        ai += 1;
      }
    }

    let chosen: i32 = -1;
    for (let s: i32 = 0; s < MAX_SSA_SLOTS; s++) {
      if (slotBusy[s] == 0) {
        chosen = s;
        break;
      }
    }
    if (chosen < 0) return -1;

    slotBusy[chosen] = 1;
    valSlot[v] = chosen;
    active[activeCnt] = v;
    activeCnt += 1;
    if (chosen > maxSlotUsed) maxSlotUsed = chosen;
  }

  return maxSlotUsed + 1;
}

// ---------- 3. Low-level 6502 Frame / ZP / Memory Helpers ----------

@unsafe
function emitLoadFrameOffToZp(st: MosState, off: i32, dstZp: i32): void {
  let b: usize = st.buf;
  let fp: i32 = zpFp(st);
  let ptr0: i32 = zpPtr0(st);
  if (off <= 252) {
    mLdyImm(b, off);
    for (let i: i32 = 0; i < 4; i++) {
      mLdaIndY(b, fp);
      mStaZp(b, dstZp + i);
      if (i < 3) mIny(b);
    }
  } else {
    mMovZp16(b, ptr0, fp);
    mAddZp16Imm(b, ptr0, off);
    mLdyImm(b, 0);
    for (let i: i32 = 0; i < 4; i++) {
      mLdaIndY(b, ptr0);
      mStaZp(b, dstZp + i);
      if (i < 3) mIny(b);
    }
  }
}

@unsafe
function emitStoreZpToFrameOff(st: MosState, off: i32, srcZp: i32): void {
  let b: usize = st.buf;
  let fp: i32 = zpFp(st);
  let ptr0: i32 = zpPtr0(st);
  if (off <= 252) {
    mLdyImm(b, off);
    for (let i: i32 = 0; i < 4; i++) {
      mLdaZp(b, srcZp + i);
      mStaIndY(b, fp);
      if (i < 3) mIny(b);
    }
  } else {
    mMovZp16(b, ptr0, fp);
    mAddZp16Imm(b, ptr0, off);
    mLdyImm(b, 0);
    for (let i: i32 = 0; i < 4; i++) {
      mLdaZp(b, srcZp + i);
      mStaIndY(b, ptr0);
      if (i < 3) mIny(b);
    }
  }
}

@unsafe
function loadValToZp(ctx: MosSsaCtx, v: i32, dstZp: i32): void {
  if (v < 0 || v >= ctx.f.valCount) {
    mMovImm32(ctx.b, dstZp, 0);
    return;
  }
  if (isConstI64Val(ctx.f, v)) {
    mMovImm32(ctx.b, dstZp, ctx.f.valConstPtr[v] as i32);
    return;
  }
  let slot: i32 = ctx.valSlot[v];
  if (slot < 0) {
    mMovImm32(ctx.b, dstZp, 0);
    return;
  }
  emitLoadFrameOffToZp(ctx.st, slot * 4, dstZp);
}

@unsafe
function storeZpToVal(ctx: MosSsaCtx, v: i32, srcZp: i32): void {
  if (v < 0 || v >= ctx.f.valCount) return;
  let slot: i32 = ctx.valSlot[v];
  if (slot < 0) return;
  emitStoreZpToFrameOff(ctx.st, slot * 4, srcZp);
}

@unsafe
function emitSignExtByteToUpper3(b: usize, r0: i32, byteIdx: i32): void {
  mLdaZp(b, r0 + byteIdx);
  let pos: i32 = mBranch(b, BR_BPL, 0);
  mLdaImm(b, 0xFF);
  let done: i32 = mBranch(b, BR_BNE, 0);
  mPatchRel8(b, pos, mLen(b));
  mLdaImm(b, 0);
  mPatchRel8(b, done, mLen(b));
  for (let i: i32 = byteIdx + 1; i < 4; i++) {
    mStaZp(b, r0 + i);
  }
}

@unsafe
function emitLoadFromPtr0(st: MosState, ty: i32): void {
  let b: usize = st.buf;
  let r0: i32 = zpR0(st);
  let ptr0: i32 = zpPtr0(st);
  mLdyImm(b, 0);
  if (ty == TY_U8 || ty == TY_BOOL) {
    mLdaIndY(b, ptr0);
    mStaZp(b, r0 + 0);
    mLdaImm(b, 0);
    mStaZp(b, r0 + 1);
    mStaZp(b, r0 + 2);
    mStaZp(b, r0 + 3);
  } else if (ty == TY_I8) {
    mLdaIndY(b, ptr0);
    mStaZp(b, r0 + 0);
    let pos: i32 = mBranch(b, BR_BPL, 0);
    mLdaImm(b, 0xFF);
    let done: i32 = mBranch(b, BR_BNE, 0);
    mPatchRel8(b, pos, mLen(b));
    mLdaImm(b, 0);
    mPatchRel8(b, done, mLen(b));
    mStaZp(b, r0 + 1);
    mStaZp(b, r0 + 2);
    mStaZp(b, r0 + 3);
  } else if (ty == TY_U16 || ty == TY_USIZE || isPtrType(ty)) {
    mLdaIndY(b, ptr0); mStaZp(b, r0 + 0);
    mIny(b);
    mLdaIndY(b, ptr0); mStaZp(b, r0 + 1);
    mLdaImm(b, 0);
    mStaZp(b, r0 + 2);
    mStaZp(b, r0 + 3);
  } else if (ty == TY_I16) {
    mLdaIndY(b, ptr0); mStaZp(b, r0 + 0);
    mIny(b);
    mLdaIndY(b, ptr0); mStaZp(b, r0 + 1);
    let pos: i32 = mBranch(b, BR_BPL, 0);
    mLdaImm(b, 0xFF);
    let done: i32 = mBranch(b, BR_BNE, 0);
    mPatchRel8(b, pos, mLen(b));
    mLdaImm(b, 0);
    mPatchRel8(b, done, mLen(b));
    mStaZp(b, r0 + 2);
    mStaZp(b, r0 + 3);
  } else {
    for (let i: i32 = 0; i < 4; i++) {
      mLdaIndY(b, ptr0);
      mStaZp(b, r0 + i);
      if (i < 3) mIny(b);
    }
  }
}

@unsafe
function emitStoreToPtr0(st: MosState, ty: i32): void {
  let b: usize = st.buf;
  let r0: i32 = zpR0(st);
  let ptr0: i32 = zpPtr0(st);
  mLdyImm(b, 0);
  if (ty == TY_U8 || ty == TY_I8 || ty == TY_BOOL) {
    mLdaZp(b, r0 + 0);
    mStaIndY(b, ptr0);
  } else if (ty == TY_U16 || ty == TY_I16 || ty == TY_USIZE || isPtrType(ty)) {
    mLdaZp(b, r0 + 0); mStaIndY(b, ptr0);
    mIny(b);
    mLdaZp(b, r0 + 1); mStaIndY(b, ptr0);
  } else {
    for (let i: i32 = 0; i < 4; i++) {
      mLdaZp(b, r0 + i);
      mStaIndY(b, ptr0);
      if (i < 3) mIny(b);
    }
  }
}

@unsafe
function emitTestR0Zero(st: MosState): void {
  let b: usize = st.buf;
  let r0: i32 = zpR0(st);
  mLdaZp(b, r0 + 0);
  mOraZp(b, r0 + 1);
  mOraZp(b, r0 + 2);
  mOraZp(b, r0 + 3);
}

// Compute effective 16-bit address [baseVal + idxVal * scale + disp] into PTR0.
@unsafe
function emitMemAddrToPtr0(ctx: MosSsaCtx, baseVal: i32, idxVal: i32, scale: i32, disp64: i64): void {
  let b: usize = ctx.b;
  let st: MosState = ctx.st;
  let r0: i32 = zpR0(st);
  let r1: i32 = zpR1(st);
  let ptr0: i32 = zpPtr0(st);
  let disp: i32 = disp64 as i32;
  let effScale: i32 = scale > 0 ? scale : 1;

  if (idxVal < 0) {
    loadValToZp(ctx, baseVal, r0);
    mMovZp16(b, ptr0, r0);
    if ((disp & 0xFFFF) != 0) mAddZp16Imm(b, ptr0, disp & 0xFFFF);
    return;
  }

  loadValToZp(ctx, idxVal, r0);
  if (effScale == 2) {
    mAslZp(b, r0); mRolZp(b, r0 + 1);
  } else if (effScale == 4) {
    mAslZp(b, r0); mRolZp(b, r0 + 1);
    mAslZp(b, r0); mRolZp(b, r0 + 1);
  } else if (effScale == 8) {
    mAslZp(b, r0); mRolZp(b, r0 + 1);
    mAslZp(b, r0); mRolZp(b, r0 + 1);
    mAslZp(b, r0); mRolZp(b, r0 + 1);
  } else if (effScale > 1) {
    mMovZp32(b, r1, r0);
    mMovImm32(b, r0, effScale);
    mJsrAbs(b, st.org + ctx.rt.offMul32);
  }

  loadValToZp(ctx, baseVal, r1);
  mClc(b);
  mLdaZp(b, r1 + 0); mAdcZp(b, r0 + 0); mStaZp(b, ptr0 + 0);
  mLdaZp(b, r1 + 1); mAdcZp(b, r0 + 1); mStaZp(b, ptr0 + 1);
  if ((disp & 0xFFFF) != 0) mAddZp16Imm(b, ptr0, disp & 0xFFFF);
}

// ---------- 4. Parallel Copy & Jump Patching ----------

@unsafe
function ensurePcCap(ctx: MosSsaCtx, need: i32): void {
  if (need <= ctx.pcCap) return;
  let nc: i32 = ctx.pcCap * 2;
  while (nc < need) nc *= 2;
  ctx.pcDst = alloc(nc * 4) as ptr<i32>;
  ctx.pcSrc = alloc(nc * 4) as ptr<i32>;
  ctx.pcConstDst = alloc(nc * 4) as ptr<i32>;
  ctx.pcConstImm = alloc(nc * 4) as ptr<i32>;
  ctx.pcCap = nc;
}

@unsafe
function emitCopySlot(ctx: MosSsaCtx, dstSlot: i32, srcSlot: i32): void {
  let st: MosState = ctx.st;
  let r0: i32 = zpR0(st);
  let r3: i32 = zpR3(st);
  if (srcSlot == SCRATCH_ZP_SRC) {
    emitStoreZpToFrameOff(st, dstSlot * 4, r3);
    return;
  }
  if (dstSlot == srcSlot) return;
  emitLoadFrameOffToZp(st, srcSlot * 4, r0);
  emitStoreZpToFrameOff(st, dstSlot * 4, r0);
}

@unsafe
function emitParallelCopies(ctx: MosSsaCtx, slotCopyCount: i32, constCount: i32): void {
  let st: MosState = ctx.st;
  let b: usize = ctx.b;
  let r0: i32 = zpR0(st);
  let r3: i32 = zpR3(st);
  let rem: i32 = slotCopyCount;

  while (rem > 0) {
    let readyIdx: i32 = -1;
    for (let i: i32 = 0; i < rem; i++) {
      let d: i32 = ctx.pcDst[i];
      let usedAsSrc: bool = false;
      for (let j: i32 = 0; j < rem; j++) {
        if (ctx.pcSrc[j] == d) {
          usedAsSrc = true;
          break;
        }
      }
      if (!usedAsSrc) {
        readyIdx = i;
        break;
      }
    }

    if (readyIdx >= 0) {
      emitCopySlot(ctx, ctx.pcDst[readyIdx], ctx.pcSrc[readyIdx]);
      rem -= 1;
      if (readyIdx < rem) {
        ctx.pcDst[readyIdx] = ctx.pcDst[rem];
        ctx.pcSrc[readyIdx] = ctx.pcSrc[rem];
      }
    } else {
      // Break cycle using ZP scratch slot R3 (untouched by emitCopySlot)
      let origSrc: i32 = ctx.pcSrc[0];
      emitLoadFrameOffToZp(st, origSrc * 4, r3);
      for (let j: i32 = 0; j < rem; j++) {
        if (ctx.pcSrc[j] == origSrc) {
          ctx.pcSrc[j] = SCRATCH_ZP_SRC;
        }
      }
    }
  }

  for (let i: i32 = 0; i < constCount; i++) {
    mMovImm32(b, r0, ctx.pcConstImm[i]);
    emitStoreZpToFrameOff(st, ctx.pcConstDst[i] * 4, r0);
  }
}

@unsafe
function edgeHasNonTrivialCopy(ctx: MosSsaCtx, targetBlkId: i32, argStart: i32, argCount: i32): bool {
  if (argCount <= 0 || targetBlkId < 0) return false;
  let f: SsaFunc = ctx.f;
  let tblk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, targetBlkId));
  let n: i32 = argCount < tblk.paramCount ? argCount : tblk.paramCount;
  for (let i: i32 = 0; i < n; i++) {
    let dstVal: i32 = f.blockParamsPtr[tblk.paramStart + i];
    let srcVal: i32 = f.jmpArgsPtr[argStart + i];
    if (dstVal < 0 || dstVal >= f.valCount) continue;
    let dSlot: i32 = ctx.valSlot[dstVal];
    if (dSlot < 0) continue;
    if (isConstI64Val(f, srcVal)) return true;
    if (srcVal >= 0 && srcVal < f.valCount) {
      let sSlot: i32 = ctx.valSlot[srcVal];
      if (sSlot >= 0 && sSlot != dSlot) return true;
    }
  }
  return false;
}

@unsafe
function emitEdgeCopies(ctx: MosSsaCtx, targetBlkId: i32, argStart: i32, argCount: i32): void {
  if (argCount <= 0 || targetBlkId < 0) return;
  let f: SsaFunc = ctx.f;
  let tblk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, targetBlkId));
  let n: i32 = argCount < tblk.paramCount ? argCount : tblk.paramCount;
  if (n <= 0) return;
  ensurePcCap(ctx, n);

  let slotCnt: i32 = 0;
  let constCnt: i32 = 0;
  for (let i: i32 = 0; i < n; i++) {
    let dstVal: i32 = f.blockParamsPtr[tblk.paramStart + i];
    let srcVal: i32 = f.jmpArgsPtr[argStart + i];
    if (dstVal < 0 || dstVal >= f.valCount) continue;
    let dSlot: i32 = ctx.valSlot[dstVal];
    if (dSlot < 0) continue;
    if (isConstI64Val(f, srcVal)) {
      ctx.pcConstDst[constCnt] = dSlot;
      ctx.pcConstImm[constCnt] = f.valConstPtr[srcVal] as i32;
      constCnt += 1;
    } else if (srcVal >= 0 && srcVal < f.valCount) {
      let sSlot: i32 = ctx.valSlot[srcVal];
      if (sSlot >= 0 && sSlot != dSlot) {
        ctx.pcDst[slotCnt] = dSlot;
        ctx.pcSrc[slotCnt] = sSlot;
        slotCnt += 1;
      }
    }
  }
  if (slotCnt > 0 || constCnt > 0) {
    emitParallelCopies(ctx, slotCnt, constCnt);
  }
}

@unsafe
function addBlkJmpPatch(ctx: MosSsaCtx, patchOff: i32, targetBlk: i32): void {
  if (ctx.jmpPatchCount >= ctx.jmpPatchCap) {
    let nc: i32 = ctx.jmpPatchCap * 2;
    let np: ptr<i32> = alloc(nc * 4) as ptr<i32>;
    let nt: ptr<i32> = alloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < ctx.jmpPatchCount; i++) {
      np[i] = ctx.jmpPatches[i];
      nt[i] = ctx.jmpTargets[i];
    }
    ctx.jmpPatches = np;
    ctx.jmpTargets = nt;
    ctx.jmpPatchCap = nc;
  }
  let idx: i32 = ctx.jmpPatchCount;
  ctx.jmpPatches[idx] = patchOff;
  ctx.jmpTargets[idx] = targetBlk;
  ctx.jmpPatchCount = idx + 1;
}

@unsafe
function addEpiPatch(ctx: MosSsaCtx, patchOff: i32): void {
  if (ctx.epiPatchCount >= ctx.epiPatchCap) {
    let nc: i32 = ctx.epiPatchCap * 2;
    let np: ptr<i32> = alloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < ctx.epiPatchCount; i++) np[i] = ctx.epiPatches[i];
    ctx.epiPatches = np;
    ctx.epiPatchCap = nc;
  }
  ctx.epiPatches[ctx.epiPatchCount] = patchOff;
  ctx.epiPatchCount += 1;
}

@unsafe
function emitJmpBlk(ctx: MosSsaCtx, targetBlk: i32): void {
  let pOff: i32 = mJmpAbs(ctx.b, 0);
  addBlkJmpPatch(ctx, pOff, targetBlk);
}

@unsafe
function emitLongBrBlk(ctx: MosSsaCtx, bccOpc: i32, targetBlk: i32): void {
  let pOff: i32 = mLongBranch(ctx.b, bccOpc, 0);
  addBlkJmpPatch(ctx, pOff, targetBlk);
}

// ---------- 5. Instruction Emitter ----------

@unsafe
function emitSsaInst6502(ctx: MosSsaCtx, inst: SsaInst): void {
  if ((inst.flags & IF_DEAD) != 0) return;
  let op: i32 = inst.op;
  if (op == OP_NOP || op == OP_BLK_PARAM) return;

  let st: MosState = ctx.st;
  let b: usize = ctx.b;
  let rt: MosRuntime = ctx.rt;
  let f: SsaFunc = ctx.f;
  let sp: i32 = zpSp(st);
  let r0: i32 = zpR0(st);
  let r1: i32 = zpR1(st);
  let ptr0: i32 = zpPtr0(st);

  if (op == OP_CONST_I64) {
    if (!isConstI64Val(f, inst.dstVal)) {
      mMovImm32(b, r0, inst.imm64 as i32);
      storeZpToVal(ctx, inst.dstVal, r0);
    }
    return;
  }

  if (op == OP_PARAM) {
    if (inst.dstVal >= 0 && ctx.valSlot[inst.dstVal] >= 0) {
      let inOff: i32 = ctx.localBytes + 2 + inst.aux * 4;
      emitLoadFrameOffToZp(st, inOff, r0);
      storeZpToVal(ctx, inst.dstVal, r0);
    }
    return;
  }

  if (op == OP_STR_ADDR) {
    if (inst.dstVal < 0 || ctx.valSlot[inst.dstVal] < 0) return;
    let strPtr: usize = inst.imm64 as usize;
    let strLen: i32 = inst.aux;
    mByte(b, 0xA9); // LDA #lo
    let loOff: i32 = mLen(b);
    mByte(b, 0);
    mStaZp(b, r0 + 0);
    mByte(b, 0xA9); // LDA #hi
    let hiOff: i32 = mLen(b);
    mByte(b, 0);
    mStaZp(b, r0 + 1);
    mLdaImm(b, 0);
    mStaZp(b, r0 + 2);
    mStaZp(b, r0 + 3);
    // Push lo (kind=2) then hi (kind=3) so hi->next == lo in patch6502Image
    st.strFixups = addMStrFixup(st.strFixups, loOff, strPtr, strLen, 2);
    st.strFixups = addMStrFixup(st.strFixups, hiOff, strPtr, strLen, 3);
    storeZpToVal(ctx, inst.dstVal, r0);
    return;
  }

  if (op == OP_COPY) {
    if (inst.dstVal < 0 || ctx.valSlot[inst.dstVal] < 0) return;
    loadValToZp(ctx, inst.arg0, r0);
    let dstTy: i32 = inst.ty;
    if (dstTy == TY_U8 || dstTy == TY_BOOL) {
      mLdaImm(b, 0);
      mStaZp(b, r0 + 1); mStaZp(b, r0 + 2); mStaZp(b, r0 + 3);
    } else if (dstTy == TY_I8) {
      emitSignExtByteToUpper3(b, r0, 0);
    } else if (dstTy == TY_U16 || dstTy == TY_USIZE || isPtrType(dstTy)) {
      mLdaImm(b, 0);
      mStaZp(b, r0 + 2); mStaZp(b, r0 + 3);
    } else if (dstTy == TY_I16) {
      emitSignExtByteToUpper3(b, r0, 1);
    }
    storeZpToVal(ctx, inst.dstVal, r0);
    return;
  }

  if (op == OP_ADD || op == OP_SUB || op == OP_MUL || op == OP_SDIV || op == OP_SREM || op == OP_SHL || op == OP_ASHR) {
    if (inst.dstVal < 0 || ctx.valSlot[inst.dstVal] < 0) return;
    loadValToZp(ctx, inst.arg0, r1);
    loadValToZp(ctx, inst.arg1, r0);
    let isUns: bool = inst.arg0 >= 0 && inst.arg0 < f.valCount && isUnsigned32Ty(f.valTypePtr[inst.arg0]);
    if (op == OP_ADD) mJsrAbs(b, st.org + rt.offAdd32);
    else if (op == OP_SUB) mJsrAbs(b, st.org + rt.offSub32);
    else if (op == OP_MUL) mJsrAbs(b, st.org + rt.offMul32);
    else if (op == OP_SDIV) mJsrAbs(b, st.org + (isUns ? rt.offUdiv32 : rt.offSdiv32));
    else if (op == OP_SREM) mJsrAbs(b, st.org + (isUns ? rt.offUmod32 : rt.offSmod32));
    else if (op == OP_SHL) mJsrAbs(b, st.org + rt.offShl32);
    else mJsrAbs(b, st.org + (isUns ? rt.offShr32U : rt.offShr32S));
    storeZpToVal(ctx, inst.dstVal, r0);
    return;
  }

  if (op == OP_AND || op == OP_OR || op == OP_XOR) {
    if (inst.dstVal < 0 || ctx.valSlot[inst.dstVal] < 0) return;
    loadValToZp(ctx, inst.arg0, r1);
    loadValToZp(ctx, inst.arg1, r0);
    for (let i: i32 = 0; i < 4; i++) {
      mLdaZp(b, r1 + i);
      if (op == OP_AND) mAndZp(b, r0 + i);
      else if (op == OP_OR) mOraZp(b, r0 + i);
      else mEorZp(b, r0 + i);
      mStaZp(b, r0 + i);
    }
    storeZpToVal(ctx, inst.dstVal, r0);
    return;
  }

  if (op == OP_NEG) {
    if (inst.dstVal < 0 || ctx.valSlot[inst.dstVal] < 0) return;
    loadValToZp(ctx, inst.arg0, r0);
    mJsrAbs(b, st.org + rt.offNeg32);
    storeZpToVal(ctx, inst.dstVal, r0);
    return;
  }

  if (op == OP_NOT) {
    if (inst.dstVal < 0 || ctx.valSlot[inst.dstVal] < 0) return;
    loadValToZp(ctx, inst.arg0, r0);
    for (let i: i32 = 0; i < 4; i++) {
      mLdaZp(b, r0 + i);
      mEorImm(b, 0xFF);
      mStaZp(b, r0 + i);
    }
    storeZpToVal(ctx, inst.dstVal, r0);
    return;
  }

  if (op == OP_LNOT) {
    if (inst.dstVal < 0 || ctx.valSlot[inst.dstVal] < 0) return;
    loadValToZp(ctx, inst.arg0, r0);
    emitTestR0Zero(st);
    let isZero: i32 = mBranch(b, BR_BEQ, 0);
    mMovImm32(b, r0, 0);
    let done: i32 = mBranch(b, BR_BEQ, 0);
    mPatchRel8(b, isZero, mLen(b));
    mMovImm32(b, r0, 1);
    mPatchRel8(b, done, mLen(b));
    storeZpToVal(ctx, inst.dstVal, r0);
    return;
  }

  if (op == OP_CMP) {
    if (inst.dstVal < 0 || ctx.valSlot[inst.dstVal] < 0) return;
    let cc: i32 = inst.aux;
    let isUns: bool = inst.arg0 >= 0 && inst.arg0 < f.valCount && isUnsigned32Ty(f.valTypePtr[inst.arg0]);
    if (cc == CC_EQ) {
      loadValToZp(ctx, inst.arg0, r1);
      loadValToZp(ctx, inst.arg1, r0);
      mJsrAbs(b, st.org + rt.offEq32);
    } else if (cc == CC_NE) {
      loadValToZp(ctx, inst.arg0, r1);
      loadValToZp(ctx, inst.arg1, r0);
      mJsrAbs(b, st.org + rt.offNeq32);
    } else if (cc == CC_LT) {
      loadValToZp(ctx, inst.arg0, r1);
      loadValToZp(ctx, inst.arg1, r0);
      mJsrAbs(b, st.org + (isUns ? rt.offLt32U : rt.offLt32S));
    } else if (cc == CC_GE) {
      loadValToZp(ctx, inst.arg0, r1);
      loadValToZp(ctx, inst.arg1, r0);
      mJsrAbs(b, st.org + (isUns ? rt.offLt32U : rt.offLt32S));
      mLdaZp(b, r0); mEorImm(b, 1); mStaZp(b, r0);
    } else if (cc == CC_GT) {
      loadValToZp(ctx, inst.arg1, r1);
      loadValToZp(ctx, inst.arg0, r0);
      mJsrAbs(b, st.org + (isUns ? rt.offLt32U : rt.offLt32S));
    } else {
      // CC_LE: !(arg1 < arg0)
      loadValToZp(ctx, inst.arg1, r1);
      loadValToZp(ctx, inst.arg0, r0);
      mJsrAbs(b, st.org + (isUns ? rt.offLt32U : rt.offLt32S));
      mLdaZp(b, r0); mEorImm(b, 1); mStaZp(b, r0);
    }
    storeZpToVal(ctx, inst.dstVal, r0);
    return;
  }

  if (op == OP_SELECT) {
    if (inst.dstVal < 0 || ctx.valSlot[inst.dstVal] < 0) return;
    loadValToZp(ctx, inst.arg0, r0);
    emitTestR0Zero(st);
    let jFalse: i32 = mLongBranch(b, BR_BEQ, 0);
    loadValToZp(ctx, inst.arg1, r0);
    let jEnd: i32 = mJmpAbs(b, 0);
    mPatchU16(b, jFalse, st.org + mLen(b));
    loadValToZp(ctx, inst.arg2, r0);
    mPatchU16(b, jEnd, st.org + mLen(b));
    storeZpToVal(ctx, inst.dstVal, r0);
    return;
  }

  if (op == OP_SEXT) {
    if (inst.dstVal < 0 || ctx.valSlot[inst.dstVal] < 0) return;
    loadValToZp(ctx, inst.arg0, r0);
    if (inst.aux == TY_I8) {
      emitSignExtByteToUpper3(b, r0, 0);
    } else if (inst.aux == TY_I16) {
      emitSignExtByteToUpper3(b, r0, 1);
    }
    storeZpToVal(ctx, inst.dstVal, r0);
    return;
  }

  if (op == OP_LOAD) {
    if (inst.dstVal < 0 || ctx.valSlot[inst.dstVal] < 0) return;
    let memTy: i32 = (inst.aux & 65535) != 0 ? (inst.aux & 65535) : inst.ty;
    let scale: i32 = (inst.aux >> 16) & 65535;
    if (inst.arg1 < 0 && isConstI64Val(f, inst.arg0) && (memTy == TY_U8 || memTy == TY_BOOL)) {
      let absAddr: i32 = ((f.valConstPtr[inst.arg0] as i32) + (inst.imm64 as i32)) & 0xFFFF;
      mLdaAbs(b, absAddr);
      mStaZp(b, r0 + 0);
      mLdaImm(b, 0);
      mStaZp(b, r0 + 1);
      mStaZp(b, r0 + 2);
      mStaZp(b, r0 + 3);
      storeZpToVal(ctx, inst.dstVal, r0);
      return;
    }
    emitMemAddrToPtr0(ctx, inst.arg0, inst.arg1, scale, inst.imm64);
    emitLoadFromPtr0(st, memTy);
    storeZpToVal(ctx, inst.dstVal, r0);
    return;
  }

  if (op == OP_STORE) {
    let memTy: i32 = (inst.aux & 65535) != 0 ? (inst.aux & 65535) : inst.ty;
    let scale: i32 = (inst.aux >> 16) & 65535;
    if (inst.arg1 < 0 && isConstI64Val(f, inst.arg0) && (memTy == TY_U8 || memTy == TY_I8 || memTy == TY_BOOL)) {
      let absAddr: i32 = ((f.valConstPtr[inst.arg0] as i32) + (inst.imm64 as i32)) & 0xFFFF;
      loadValToZp(ctx, inst.arg2, r0);
      mLdaZp(b, r0 + 0);
      mStaAbs(b, absAddr);
      return;
    }
    emitMemAddrToPtr0(ctx, inst.arg0, inst.arg1, scale, inst.imm64);
    loadValToZp(ctx, inst.arg2, r0);
    emitStoreToPtr0(st, memTy);
    return;
  }

  if (op == OP_LOAD_GLOBAL) {
    if (inst.dstVal < 0 || ctx.valSlot[inst.dstVal] < 0) return;
    let gIdx: i32 = inst.aux;
    for (let i: i32 = 0; i < 4; i++) {
      mByte(b, 0xAD); // LDA abs
      let pOff: i32 = mLen(b);
      mByte(b, 0); mByte(b, 0);
      st.globalFixups = addMFixup(st.globalFixups, pOff, gIdx, i, 0);
      mStaZp(b, r0 + i);
    }
    storeZpToVal(ctx, inst.dstVal, r0);
    return;
  }

  if (op == OP_STORE_GLOBAL) {
    let gIdx: i32 = inst.aux;
    loadValToZp(ctx, inst.arg0, r0);
    for (let i: i32 = 0; i < 4; i++) {
      mLdaZp(b, r0 + i);
      mByte(b, 0x8D); // STA abs
      let pOff: i32 = mLen(b);
      mByte(b, 0); mByte(b, 0);
      st.globalFixups = addMFixup(st.globalFixups, pOff, gIdx, i, 0);
    }
    return;
  }

  if (op == OP_CALL) {
    let argStart: i32 = inst.arg0;
    let argc: i32 = inst.arg1;
    let fnIdx: i32 = inst.aux;

    if (fnIdx == BUILTIN_HOST_PRINT) {
      if (argc >= 1) loadValToZp(ctx, f.callArgsPtr[argStart], r1);
      else mMovImm32(b, r1, 0);
      if (argc >= 2) loadValToZp(ctx, f.callArgsPtr[argStart + 1], r0);
      else mMovImm32(b, r0, 0);
      mJsrAbs(b, st.org + rt.offPrint);
      if (inst.dstVal >= 0 && inst.ty != TY_VOID && ctx.valSlot[inst.dstVal] >= 0) {
        storeZpToVal(ctx, inst.dstVal, r0);
      }
      return;
    }

    if (fnIdx == BUILTIN_HOST_EXIT) {
      if (argc >= 1) loadValToZp(ctx, f.callArgsPtr[argStart], r0);
      else mMovImm32(b, r0, 0);
      mJsrAbs(b, st.org + rt.offExit);
      return;
    }

    // Standard user function call: push args in reverse order onto software stack [SP]
    let ai: i32 = argc - 1;
    while (ai >= 0) {
      loadValToZp(ctx, f.callArgsPtr[argStart + ai], r0);
      mPush32(b, sp, r0);
      ai -= 1;
    }
    let callPatch: i32 = mJsrAbs(b, 0);
    st.callFixups = addMFixup(st.callFixups, callPatch, fnIdx, 0, 0);
    if (argc > 0) mAddZp16Imm(b, sp, argc * 4);
    if (inst.dstVal >= 0 && inst.ty != TY_VOID && ctx.valSlot[inst.dstVal] >= 0) {
      storeZpToVal(ctx, inst.dstVal, r0);
    }
    return;
  }
}

// ---------- 6. Terminator Emitter ----------

@unsafe
function emitTerminator6502(ctx: MosSsaCtx, blk: SsaBlock, nextBlkId: i32): void {
  let term: i32 = blk.termOp;
  let b: usize = ctx.b;
  let st: MosState = ctx.st;
  let r0: i32 = zpR0(st);

  if (term == TERM_JMP) {
    emitEdgeCopies(ctx, blk.succ0, blk.jmpArg0Start, blk.jmpArg0Count);
    if (blk.succ0 != nextBlkId) {
      emitJmpBlk(ctx, blk.succ0);
    }
    return;
  }

  if (term == TERM_BR) {
    let hasThen: bool = edgeHasNonTrivialCopy(ctx, blk.succ0, blk.jmpArg0Start, blk.jmpArg0Count);
    let hasElse: bool = edgeHasNonTrivialCopy(ctx, blk.succ1, blk.jmpArg1Start, blk.jmpArg1Count);

    loadValToZp(ctx, blk.condVal, r0);
    emitTestR0Zero(st);

    if (!hasThen && !hasElse) {
      if (blk.succ0 == nextBlkId) {
        emitLongBrBlk(ctx, BR_BEQ, blk.succ1);
      } else if (blk.succ1 == nextBlkId) {
        emitLongBrBlk(ctx, BR_BNE, blk.succ0);
      } else {
        emitLongBrBlk(ctx, BR_BNE, blk.succ0);
        emitJmpBlk(ctx, blk.succ1);
      }
      return;
    }

    if (!hasThen) {
      emitLongBrBlk(ctx, BR_BNE, blk.succ0);
      emitEdgeCopies(ctx, blk.succ1, blk.jmpArg1Start, blk.jmpArg1Count);
      if (blk.succ1 != nextBlkId) emitJmpBlk(ctx, blk.succ1);
      return;
    }

    if (!hasElse) {
      emitLongBrBlk(ctx, BR_BEQ, blk.succ1);
      emitEdgeCopies(ctx, blk.succ0, blk.jmpArg0Start, blk.jmpArg0Count);
      if (blk.succ0 != nextBlkId) emitJmpBlk(ctx, blk.succ0);
      return;
    }

    let pElseStub: i32 = mLongBranch(b, BR_BEQ, 0);
    emitEdgeCopies(ctx, blk.succ0, blk.jmpArg0Start, blk.jmpArg0Count);
    emitJmpBlk(ctx, blk.succ0);
    mPatchU16(b, pElseStub, st.org + mLen(b));
    emitEdgeCopies(ctx, blk.succ1, blk.jmpArg1Start, blk.jmpArg1Count);
    if (blk.succ1 != nextBlkId) emitJmpBlk(ctx, blk.succ1);
    return;
  }

  if (term == TERM_RET) {
    if (blk.retVal >= 0) {
      loadValToZp(ctx, blk.retVal, r0);
    }
    if (nextBlkId >= 0) {
      let jEpi: i32 = mJmpAbs(b, 0);
      addEpiPatch(ctx, jEpi);
    }
    return;
  }

  // TERM_NONE fallback
  if (nextBlkId >= 0) {
    let jEpi: i32 = mJmpAbs(b, 0);
    addEpiPatch(ctx, jEpi);
  }
}

// ---------- 7. Public Entry Point ----------

@unsafe
export function emitSsaFn6502(st: MosState, ssaFnPtr: usize): bool {
  if (ssaFnPtr == 0) return false;
  let f: SsaFunc = changetype<SsaFunc>(ssaFnPtr);
  if (f.blockCount <= 0) return false;

  if (f.rpoCount <= 0) {
    ssaComputeRpoAndPreds(ssaFnPtr);
    ssaComputeDomTree(ssaFnPtr);
  } else if (f.idomPtr[0] < 0) {
    ssaComputeDomTree(ssaFnPtr);
  }

  if (!isEligibleSsa6502(f)) return false;

  let valAllocCount: i32 = f.valCount > 0 ? f.valCount : 1;
  let valSlot: ptr<i32> = alloc(valAllocCount * 4) as ptr<i32>;
  let numSlots: i32 = allocateSsaSlots(f, ssaFnPtr, valSlot);
  if (numSlots < 0 || numSlots > MAX_SSA_SLOTS) return false;

  let b: usize = st.buf;
  let rt: MosRuntime = changetype<MosRuntime>(st.rt);
  let sp: i32 = zpSp(st);
  let fp: i32 = zpFp(st);
  let localBytes: i32 = numSlots * 4;

  st.localBytes = localBytes;
  st.curParamCount = f.paramCount;
  st.epilogueFixups = 0;
  st.labelFixups = 0;

  let ctxPtr: usize = alloc(sizeof(MosSsaCtx));
  let ctx: MosSsaCtx = changetype<MosSsaCtx>(ctxPtr);
  ctx.st = st;
  ctx.b = b;
  ctx.rt = rt;
  ctx.f = f;
  ctx.valSlot = valSlot;
  ctx.numSlots = numSlots;
  ctx.localBytes = localBytes;
  ctx.blkOffsets = alloc(f.blockCount * 4) as ptr<i32>;
  for (let i: i32 = 0; i < f.blockCount; i++) ctx.blkOffsets[i] = 0;
  ctx.jmpPatchCap = 64;
  ctx.jmpPatchCount = 0;
  ctx.jmpPatches = alloc(ctx.jmpPatchCap * 4) as ptr<i32>;
  ctx.jmpTargets = alloc(ctx.jmpPatchCap * 4) as ptr<i32>;
  ctx.epiPatchCap = 16;
  ctx.epiPatchCount = 0;
  ctx.epiPatches = alloc(ctx.epiPatchCap * 4) as ptr<i32>;
  ctx.pcCap = 16;
  ctx.pcDst = alloc(ctx.pcCap * 4) as ptr<i32>;
  ctx.pcSrc = alloc(ctx.pcCap * 4) as ptr<i32>;
  ctx.pcConstDst = alloc(ctx.pcCap * 4) as ptr<i32>;
  ctx.pcConstImm = alloc(ctx.pcCap * 4) as ptr<i32>;

  // Prologue: push16(FP); SP -= localBytes; FP = SP
  mPush16(b, sp, fp);
  if (localBytes > 0) mSubZp16Imm(b, sp, localBytes);
  mMovZp16(b, fp, sp);

  for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
    let bId: i32 = f.rpoPtr[ri];
    let nextBlkId: i32 = ri + 1 < f.rpoCount ? f.rpoPtr[ri + 1] : -1;
    ctx.blkOffsets[bId] = mLen(b);

    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));
    let curInst: i32 = blk.firstInst;
    while (curInst >= 0) {
      let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, curInst));
      emitSsaInst6502(ctx, inst);
      curInst = inst.nextInst;
    }

    emitTerminator6502(ctx, blk, nextBlkId);
  }

  // Shared Epilogue
  let epiOff: i32 = mLen(b);
  mMovZp16(b, sp, fp);
  if (localBytes > 0) mAddZp16Imm(b, sp, localBytes);
  mPop16(b, sp, fp);
  mRts(b);

  for (let ei: i32 = 0; ei < ctx.epiPatchCount; ei++) {
    mPatchU16(b, ctx.epiPatches[ei], st.org + epiOff);
  }
  for (let pi: i32 = 0; pi < ctx.jmpPatchCount; pi++) {
    let targetBlk: i32 = ctx.jmpTargets[pi];
    let targetOff: i32 = (targetBlk >= 0 && targetBlk < f.blockCount) ? ctx.blkOffsets[targetBlk] : 0;
    mPatchU16(b, ctx.jmpPatches[pi], st.org + targetOff);
  }

  return true;
}

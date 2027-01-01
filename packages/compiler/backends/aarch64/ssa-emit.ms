// SPDX-License-Identifier: AGPL-3.0-or-later
// Target-aware AArch64 (ARMv8-A, AAPCS64) Linear Scan RegAlloc, ISel, and Emitter for SSA IR.
import { alloc } from "../../stage0/arena";
import { Buf } from "../../src/buf";
import {
  TY_BOOL,
  TY_F32,
  TY_F64,
  TY_I16,
  TY_I32,
  TY_I64,
  TY_I8,
  TY_STRUCT_BASE,
  TY_U16,
  TY_U32,
  TY_U64,
  TY_U8,
  TY_USIZE,
  TY_VOID,
  isPtrType,
} from "../../stage0/checker";
import {
  BUILTIN_HOST_EPRINT,
  BUILTIN_HOST_EXIT,
  BUILTIN_HOST_PRINT,
  BUILTIN_HOST_TIME_NS,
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
  OP_VEC_FMA,
  OP_VEC_HADD,
  OP_VEC_LOAD,
  OP_VEC_MASKED_LOAD,
  OP_VEC_MASKED_STORE,
  OP_VEC_MAX,
  OP_VEC_MIN,
  OP_VEC_MUL,
  OP_VEC_SHUFFLE,
  OP_VEC_SPLAT,
  OP_VEC_STORE,
  OP_VEC_SUB,
  OP_XOR,
  SsaBlock,
  SsaFunc,
  SsaInst,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
  TERM_UNREACHABLE,
  VF_CONST,
  ssaBlockPtr,
  ssaComputeDomTree,
  ssaComputeRpoAndPreds,
  ssaDominates,
  ssaInstPtr,
} from "../../src/ir/ssa-ir";
import {
  AState,
  aLen,
  aPatchB26,
  aPatchCond19,
  aU32,
  addAFixup,
  addAStrFixup,
} from "./codegen";

// ---------- AArch64 Register Constants ----------

const GPR_X0: i32 = 0;
const GPR_X1: i32 = 1;
const GPR_X2: i32 = 2;
const GPR_X8: i32 = 8;
const GPR_X16: i32 = 16; // Scratch 0 (IP0)
const GPR_X17: i32 = 17; // Scratch 1 (IP1)
const GPR_X29: i32 = 29; // Frame Pointer (FP)
const GPR_X30: i32 = 30; // Link Register (LR)
const GPR_SP: i32 = 31;  // Stack Pointer / XZR

const FP_D16: i32 = 16;  // FP Scratch 0
const FP_D17: i32 = 17;  // FP Scratch 1

// Unified location encoding:
//   0..30     -> GPR (x0..x15, x19..x28)
//   32..47    -> FP/SIMD D-reg (32 + d0..d15)
//   64 + slot -> Spill slot
//   -1        -> unassigned / dead
const LOC_FP_BASE: i32 = 32;
const LOC_SPILL_BASE: i32 = 64;

// AArch64 condition codes
const COND_EQ: i32 = 0x0;
const COND_NE: i32 = 0x1;
const COND_MI: i32 = 0x4;
const COND_LS: i32 = 0x9;
const COND_GE: i32 = 0xA;
const COND_LT: i32 = 0xB;
const COND_GT: i32 = 0xC;
const COND_LE: i32 = 0xD;

struct A64RegAllocResult {
  valLocPtr: ptr<i32>;
  valIsFpPtr: ptr<i32>;
  usedCalleeGprMask: i32;
  usedCalleeFpMask: i32;
  spillSlotCount: i32;
  hasCalls: i32;
}

struct EmitCtx {
  st: AState;
  b: Buf;
  f: SsaFunc;
  ra: A64RegAllocResult;
  hasFrame: i32;
  savedGprCount: i32;
  savedGprs: ptr<i32>;
  savedFpCount: i32;
  savedFps: ptr<i32>;
  frameBytes: i32;
  spillBaseOff: i32;
  fpSaveBaseOff: i32;
  blkOffsets: ptr<i32>;
  jmpPatches: ptr<i32>;
  jmpTargets: ptr<i32>;
  jmpIsCond: ptr<i32>;
  jmpPatchCount: i32;
  jmpPatchCap: i32;
  pcDst: ptr<i32>;
  pcSrc: ptr<i32>;
  pcCap: i32;
}

// ---------- Eligibility Pre-Check ----------

@unsafe
function isSsaFnEligibleAArch64(f: SsaFunc): bool {
  for (let bi: i32 = 0; bi < f.blockCount; bi++) {
    let blk: SsaBlock = ssaBlockPtr(f, bi) as SsaBlock;
    let iid: i32 = blk.firstInst;
    while (iid >= 0) {
      let inst: SsaInst = ssaInstPtr(f, iid) as SsaInst;
      let nextIid: i32 = inst.nextInst;
      if ((inst.flags & IF_DEAD) == 0 && inst.op != OP_NOP) {
        let op: i32 = inst.op;
        if (op >= OP_VEC_MASKED_LOAD && op <= OP_VEC_MASKED_STORE) return false;
        if (op == OP_CALL) {
          let fnIdx: i32 = inst.aux;
          if (
            fnIdx < 0 &&
            fnIdx != BUILTIN_HOST_PRINT &&
            fnIdx != BUILTIN_HOST_EPRINT &&
            fnIdx != BUILTIN_HOST_EXIT &&
            fnIdx != BUILTIN_HOST_TIME_NS
          ) {
            return false;
          }
        } else if (
          op != OP_CONST_I64 &&
          op != OP_CONST_F64 &&
          op != OP_STR_ADDR &&
          op != OP_PARAM &&
          op != OP_BLK_PARAM &&
          op != OP_COPY &&
          (op < OP_ADD || op > OP_LNOT) &&
          (op < OP_FADD || op > OP_SEXT) &&
          (op < OP_LOAD || op > OP_STORE_GLOBAL) &&
          (op < OP_VEC_LOAD || op > OP_VEC_SHUFFLE)
        ) {
          return false;
        }
      }
      iid = nextIid;
    }
  }
  return true;
}

// ---------- Dual-Class AArch64 Linear Scan Register Allocator ----------

function isGprCalleeSavedA64(reg: i32): bool {
  return reg >= 19 && reg <= 28;
}

function isGprAllocatableA64(reg: i32): bool {
  return (reg >= 0 && reg <= 15) || (reg >= 19 && reg <= 28);
}

function callerGprAtA64(idx: i32): i32 {
  // Prefer x9..x15, x8 before x0..x7 to minimize parameter/return register conflicts.
  if (idx < 7) return 9 + idx; // x9..x15
  if (idx == 7) return 8;      // x8
  return idx - 8;              // x0..x7
}

function isFpCalleeSavedA64(reg: i32): bool {
  return reg >= 8 && reg <= 15;
}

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
function assignSpillSlot(res: A64RegAllocResult, v: i32): void {
  let slot: i32 = res.spillSlotCount;
  res.spillSlotCount = slot + 1;
  res.valLocPtr[v] = -(slot + 1);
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
    if (intervalLess(order[largest], order[left], valStart, isParamVal)) largest = left;
    let right: i32 = left + 1;
    if (right < len && intervalLess(order[largest], order[right], valStart, isParamVal)) largest = right;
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
function expirePool(
  activeList: ptr<i32>,
  activeCntPtr: ptr<i32>,
  ownerMap: ptr<i32>,
  ownerCap: i32,
  valLocPtr: ptr<i32>,
  valEnd: ptr<i32>,
  curStart: i32
): void {
  let cnt: i32 = activeCntPtr[0];
  let i: i32 = 0;
  while (i < cnt) {
    let v: i32 = activeList[i];
    if (valEnd[v] <= curStart) {
      let reg: i32 = valLocPtr[v];
      if (reg >= 0 && reg < ownerCap) ownerMap[reg] = -1;
      cnt -= 1;
      activeList[i] = activeList[cnt];
    } else {
      i += 1;
    }
  }
  activeCntPtr[0] = cnt;
}

@unsafe
function allocGprIntervalA64(
  res: A64RegAllocResult,
  v: i32,
  curEnd: i32,
  cross: bool,
  hint: i32,
  valEnd: ptr<i32>,
  gprOwner: ptr<i32>,
  activeGpr: ptr<i32>,
  activeGprCntPtr: ptr<i32>
): void {
  let chosen: i32 = -1;

  if (hint >= 0 && isGprAllocatableA64(hint) && gprOwner[hint] < 0) {
    if (!cross || isGprCalleeSavedA64(hint)) chosen = hint;
  }

  if (chosen < 0 && !cross) {
    for (let i: i32 = 0; i < 16; i++) {
      let r: i32 = callerGprAtA64(i);
      if (gprOwner[r] < 0) {
        chosen = r;
        break;
      }
    }
  }
  if (chosen < 0) {
    for (let r: i32 = 19; r <= 28; r++) {
      if (gprOwner[r] < 0) {
        chosen = r;
        break;
      }
    }
  }

  if (chosen >= 0) {
    res.valLocPtr[v] = chosen;
    gprOwner[chosen] = v;
    let cnt: i32 = activeGprCntPtr[0];
    activeGpr[cnt] = v;
    activeGprCntPtr[0] = cnt + 1;
    return;
  }

  let cnt: i32 = activeGprCntPtr[0];
  let bestIdx: i32 = -1;
  let bestEnd: i32 = curEnd;
  for (let i: i32 = 0; i < cnt; i++) {
    let cand: i32 = activeGpr[i];
    let candReg: i32 = res.valLocPtr[cand];
    if (cross && !isGprCalleeSavedA64(candReg)) continue;
    if (valEnd[cand] > bestEnd) {
      bestEnd = valEnd[cand];
      bestIdx = i;
    }
  }

  if (bestIdx >= 0) {
    let spillVal: i32 = activeGpr[bestIdx];
    let freedReg: i32 = res.valLocPtr[spillVal];
    assignSpillSlot(res, spillVal);
    res.valLocPtr[v] = freedReg;
    gprOwner[freedReg] = v;
    activeGpr[bestIdx] = v;
  } else {
    assignSpillSlot(res, v);
  }
}

@unsafe
function allocFpIntervalA64(
  res: A64RegAllocResult,
  v: i32,
  curEnd: i32,
  cross: bool,
  valEnd: ptr<i32>,
  fpOwner: ptr<i32>,
  activeFp: ptr<i32>,
  activeFpCntPtr: ptr<i32>
): void {
  let chosen: i32 = -1;

  if (!cross) {
    for (let r: i32 = 0; r < 8; r++) {
      if (fpOwner[r] < 0) {
        chosen = r;
        break;
      }
    }
  }
  if (chosen < 0) {
    for (let r: i32 = 8; r <= 15; r++) {
      if (fpOwner[r] < 0) {
        chosen = r;
        break;
      }
    }
  }

  if (chosen >= 0) {
    res.valLocPtr[v] = chosen;
    fpOwner[chosen] = v;
    let cnt: i32 = activeFpCntPtr[0];
    activeFp[cnt] = v;
    activeFpCntPtr[0] = cnt + 1;
    return;
  }

  let cnt: i32 = activeFpCntPtr[0];
  let bestIdx: i32 = -1;
  let bestEnd: i32 = curEnd;
  for (let i: i32 = 0; i < cnt; i++) {
    let cand: i32 = activeFp[i];
    let candReg: i32 = res.valLocPtr[cand];
    if (cross && !isFpCalleeSavedA64(candReg)) continue;
    if (valEnd[cand] > bestEnd) {
      bestEnd = valEnd[cand];
      bestIdx = i;
    }
  }

  if (bestIdx >= 0) {
    let spillVal: i32 = activeFp[bestIdx];
    let freedReg: i32 = res.valLocPtr[spillVal];
    assignSpillSlot(res, spillVal);
    res.valLocPtr[v] = freedReg;
    fpOwner[freedReg] = v;
    activeFp[bestIdx] = v;
  } else {
    assignSpillSlot(res, v);
  }
}

@unsafe
function allocAArch64Regs(fnPtr: usize): usize {
  let f: SsaFunc = fnPtr as SsaFunc;
  let resPtr: usize = alloc(sizeof(A64RegAllocResult));
  let res: A64RegAllocResult = resPtr as A64RegAllocResult;
  res.usedCalleeGprMask = 0;
  res.usedCalleeFpMask = 0;
  res.spillSlotCount = 0;
  res.hasCalls = 0;

  let valCount: i32 = f.valCount;
  if (valCount > 0) {
    res.valLocPtr = alloc(valCount * 4) as ptr<i32>;
    res.valIsFpPtr = alloc(valCount * 4) as ptr<i32>;
  } else {
    res.valLocPtr = 0 as ptr<i32>;
    res.valIsFpPtr = 0 as ptr<i32>;
  }

  for (let v: i32 = 0; v < valCount; v++) {
    res.valLocPtr[v] = -1;
    let ty: i32 = f.valTypePtr[v];
    let defInst: i32 = f.valDefInstPtr[v];
    let op: i32 = -1;
    if (defInst >= 0 && defInst < f.instCount) {
      op = (ssaInstPtr(f, defInst) as SsaInst).op;
    }
    let isFp: i32 = 0;
    if (
      ty == TY_F64 ||
      ty == TY_F32 ||
      op == OP_CONST_F64 ||
      (op >= OP_FADD && op <= OP_FNEG) ||
      (op >= OP_VEC_LOAD && op <= OP_VEC_SHUFFLE && op != OP_VEC_STORE) ||
      op == OP_ITOF
    ) {
      isFp = 1;
    }
    res.valIsFpPtr[v] = isFp;
  }

  if (f.blockCount <= 0) return resPtr;
  if (f.rpoCount <= 0) {
    ssaComputeRpoAndPreds(fnPtr);
    ssaComputeDomTree(fnPtr);
  } else if (f.idomPtr[0] < 0) {
    ssaComputeDomTree(fnPtr);
  }
  if (f.rpoCount <= 0) return resPtr;

  let nBlocks: i32 = f.blockCount;
  let blkStartPos: ptr<i32> = alloc(nBlocks * 4) as ptr<i32>;
  let blkEndPos: ptr<i32> = alloc(nBlocks * 4) as ptr<i32>;
  for (let b: i32 = 0; b < nBlocks; b++) {
    blkStartPos[b] = -1;
    blkEndPos[b] = -1;
  }

  let valAllocCount: i32 = valCount if valCount > 0 else 1;
  let valStart: ptr<i32> = alloc(valAllocCount * 4) as ptr<i32>;
  let valEnd: ptr<i32> = alloc(valAllocCount * 4) as ptr<i32>;
  let hintReg: ptr<i32> = alloc(valAllocCount * 4) as ptr<i32>;
  let isParamVal: ptr<i32> = alloc(valAllocCount * 4) as ptr<i32>;
  let crossesCall: ptr<i32> = alloc(valAllocCount * 4) as ptr<i32>;
  for (let v: i32 = 0; v < valCount; v++) {
    valStart[v] = -1;
    valEnd[v] = -1;
    hintReg[v] = -1;
    isParamVal[v] = 0;
    crossesCall[v] = 0;
  }

  let callCap: i32 = f.instCount if f.instCount > 0 else 1;
  let callPos: ptr<i32> = alloc(callCap * 4) as ptr<i32>;
  let callCount: i32 = 0;
  let curPos: i32 = 0;

  for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
    let bId: i32 = f.rpoPtr[ri];
    let blk: SsaBlock = ssaBlockPtr(f, bId) as SsaBlock;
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
      let inst: SsaInst = ssaInstPtr(f, iid) as SsaInst;
      let nextIid: i32 = inst.nextInst;
      if (inst.op != OP_NOP && (inst.flags & IF_DEAD) == 0) {
        let pos: i32 = curPos;
        if (inst.op == OP_PARAM) {
          let dst: i32 = inst.dstVal;
          recordDef(valStart, valEnd, valCount, dst, bStart, bStart + 1);
          if (dst >= 0 && dst < valCount) {
            isParamVal[dst] = 1;
            // All AArch64 args 0..7 arrive in x0..x7 matching codegen.ms
            if (res.valIsFpPtr[dst] == 0 && inst.aux >= 0 && inst.aux < 8) {
              hintReg[dst] = inst.aux;
            }
          }
        } else if (inst.op == OP_BLK_PARAM) {
          let dst: i32 = inst.dstVal;
          recordDef(valStart, valEnd, valCount, dst, bStart, bStart + 1);
          if (dst >= 0 && dst < valCount) isParamVal[dst] = 1;
        } else {
          if (inst.op == OP_CALL) {
            callPos[callCount] = pos;
            callCount += 1;
            let argStart: i32 = inst.arg0;
            let argc: i32 = inst.arg1;
            for (let ai: i32 = 0; ai < argc; ai++) {
              let av: i32 = f.callArgsPtr[argStart + ai];
              recordUse(valStart, valEnd, valCount, av, pos);
              if (av >= 0 && av < valCount && ai < 8 && res.valIsFpPtr[av] == 0 && hintReg[av] < 0) {
                hintReg[av] = ai;
              }
            }
          } else {
            recordUse(valStart, valEnd, valCount, inst.arg0, pos);
            recordUse(valStart, valEnd, valCount, inst.arg1, pos);
            recordUse(valStart, valEnd, valCount, inst.arg2, pos);
          }
          if (inst.dstVal >= 0 && inst.dstVal < valCount) {
            recordDef(valStart, valEnd, valCount, inst.dstVal, pos, pos);
            if (inst.op == OP_CALL && res.valIsFpPtr[inst.dstVal] == 0 && hintReg[inst.dstVal] < 0) {
              hintReg[inst.dstVal] = GPR_X0;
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
      recordUse(valStart, valEnd, valCount, blk.condVal, termPos);
      for (let i: i32 = 0; i < blk.jmpArg0Count; i++) {
        recordUse(valStart, valEnd, valCount, f.jmpArgsPtr[blk.jmpArg0Start + i], termPos);
      }
      for (let i: i32 = 0; i < blk.jmpArg1Count; i++) {
        recordUse(valStart, valEnd, valCount, f.jmpArgsPtr[blk.jmpArg1Start + i], termPos);
      }
    } else if (blk.termOp == TERM_JMP) {
      for (let i: i32 = 0; i < blk.jmpArg0Count; i++) {
        recordUse(valStart, valEnd, valCount, f.jmpArgsPtr[blk.jmpArg0Start + i], termPos);
      }
    } else if (blk.termOp == TERM_RET) {
      if (blk.retVal >= 0 && blk.retVal < valCount) {
        recordUse(valStart, valEnd, valCount, blk.retVal, termPos);
        if (res.valIsFpPtr[blk.retVal] == 0 && hintReg[blk.retVal] < 0) {
          hintReg[blk.retVal] = GPR_X0;
        }
      }
    }
    curPos += 2;
  }

  res.hasCalls = 1 if callCount > 0 else 0;
  if (valCount <= 0) return resPtr;

  // Extend live intervals across loop bodies (for every backedge u -> h)
  let work: ptr<i32> = alloc(nBlocks * 4) as ptr<i32>;
  let inLoop: ptr<i32> = alloc(nBlocks * 4) as ptr<i32>;
  for (let hi: i32 = 0; hi < f.rpoCount; hi++) {
    let h: i32 = f.rpoPtr[hi];
    let hBlk: SsaBlock = ssaBlockPtr(f, h) as SsaBlock;
    let hasBackedge: bool = false;
    for (let i: i32 = 0; i < nBlocks; i++) inLoop[i] = 0;
    let wp: i32 = 0;

    for (let pi: i32 = 0; pi < hBlk.predCount; pi++) {
      let u: i32 = f.predsPtr[hBlk.predStart + pi];
      if (ssaDominates(fnPtr, h, u)) {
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
      let cBlk: SsaBlock = ssaBlockPtr(f, cur) as SsaBlock;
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

    if (loopStartPos >= 0 && loopEndPos >= loopStartPos) {
      for (let v: i32 = 0; v < valCount; v++) {
        let s: i32 = valStart[v];
        let e: i32 = valEnd[v];
        if (s >= 0 && s <= loopStartPos && e >= loopStartPos && loopEndPos > e) {
          valEnd[v] = loopEndPos;
        }
      }
    }
  }

  // Mark values whose [start, end] strictly spans any OP_CALL position
  if (callCount > 0) {
    for (let v: i32 = 0; v < valCount; v++) {
      let s: i32 = valStart[v];
      let e: i32 = valEnd[v];
      if (s < 0 || e <= s) continue;
      let lo: i32 = 0;
      let hi: i32 = callCount;
      while (lo < hi) {
        let mid: i32 = (lo + hi) >> 1;
        if (callPos[mid] <= s) lo = mid + 1;
        else hi = mid;
      }
      if (lo < callCount && callPos[lo] < e) crossesCall[v] = 1;
    }
  }

  let order: ptr<i32> = alloc(valCount * 4) as ptr<i32>;
  let activeValCount: i32 = 0;
  for (let v: i32 = 0; v < valCount; v++) {
    if (valStart[v] >= 0) {
      order[activeValCount] = v;
      activeValCount += 1;
    }
  }
  sortIntervals(order, activeValCount, valStart, isParamVal);

  let gprOwner: ptr<i32> = alloc(32 * 4) as ptr<i32>;
  for (let r: i32 = 0; r < 32; r++) gprOwner[r] = -1;
  let fpOwner: ptr<i32> = alloc(16 * 4) as ptr<i32>;
  for (let r: i32 = 0; r < 16; r++) fpOwner[r] = -1;

  let activeGpr: ptr<i32> = alloc(32 * 4) as ptr<i32>;
  let activeFp: ptr<i32> = alloc(16 * 4) as ptr<i32>;
  let activeGprCntPtr: ptr<i32> = alloc(4) as ptr<i32>;
  let activeFpCntPtr: ptr<i32> = alloc(4) as ptr<i32>;
  activeGprCntPtr[0] = 0;
  activeFpCntPtr[0] = 0;

  for (let oi: i32 = 0; oi < activeValCount; oi++) {
    let v: i32 = order[oi];
    let curStart: i32 = valStart[v];
    let curEnd: i32 = valEnd[v];

    expirePool(activeGpr, activeGprCntPtr, gprOwner, 32, res.valLocPtr, valEnd, curStart);
    expirePool(activeFp, activeFpCntPtr, fpOwner, 16, res.valLocPtr, valEnd, curStart);

    let cross: bool = crossesCall[v] != 0;
    if (res.valIsFpPtr[v] == 0) {
      allocGprIntervalA64(res, v, curEnd, cross, hintReg[v], valEnd, gprOwner, activeGpr, activeGprCntPtr);
    } else {
      allocFpIntervalA64(res, v, curEnd, cross, valEnd, fpOwner, activeFp, activeFpCntPtr);
    }
  }

  let gprMask: i32 = 0;
  let fpMask: i32 = 0;
  for (let v: i32 = 0; v < valCount; v++) {
    let loc: i32 = res.valLocPtr[v];
    if (loc >= 0) {
      if (res.valIsFpPtr[v] == 0) {
        if (isGprCalleeSavedA64(loc)) gprMask = gprMask | (1 << loc);
      } else {
        if (isFpCalleeSavedA64(loc)) fpMask = fpMask | (1 << loc);
      }
    }
  }
  res.usedCalleeGprMask = gprMask;
  res.usedCalleeFpMask = fpMask;
  return resPtr;
}

// ---------- Low-level AArch64 Encoders ----------

@unsafe
function emitMovImm64(b: Buf, rd: i32, val: i64): void {
  if (val >= (0i64) && val <= (65535i64)) {
    aU32(b, 0xD2800000 | (((val as i32) & 0xFFFF) << 5) | rd);
    return;
  }
  if (val < (0i64) && val >= (-65536i64)) {
    let inv: i32 = (~(val as i32)) & 0xFFFF;
    aU32(b, 0x92800000 | (inv << 5) | rd);
    return;
  }
  let lo0: i32 = (val as i32) & 0xFFFF;
  aU32(b, 0xD2800000 | (lo0 << 5) | rd);
  let h1: i32 = ((val >> (16i64)) as i32) & 0xFFFF;
  if (h1 != 0) aU32(b, 0xF2A00000 | (h1 << 5) | rd);
  let h2: i32 = ((val >> (32i64)) as i32) & 0xFFFF;
  if (h2 != 0) aU32(b, 0xF2C00000 | (h2 << 5) | rd);
  let h3: i32 = ((val >> (48i64)) as i32) & 0xFFFF;
  if (h3 != 0) aU32(b, 0xF2E00000 | (h3 << 5) | rd);
}

@unsafe
function emitMovRR(b: Buf, rd: i32, rm: i32): void {
  if (rd == rm) return;
  aU32(b, 0xAA0003E0 | (rm << 16) | rd); // orr xd, xzr, xm
}

@unsafe
function emitAddImm12(b: Buf, rd: i32, rn: i32, imm12: i32): void {
  aU32(b, 0x91000000 | ((imm12 & 0xFFF) << 10) | (rn << 5) | rd);
}

@unsafe
function emitSubImm12(b: Buf, rd: i32, rn: i32, imm12: i32): void {
  aU32(b, 0xD1000000 | ((imm12 & 0xFFF) << 10) | (rn << 5) | rd);
}

@unsafe
function emitAddSpImm(b: Buf, bytes: i32): void {
  if (bytes <= 0) return;
  if (bytes <= 4095) {
    emitAddImm12(b, GPR_SP, GPR_SP, bytes);
  } else {
    emitMovImm64(b, GPR_X16, bytes as i64);
    aU32(b, 0x8B2063FF | (GPR_X16 << 16)); // add sp, sp, x16
  }
}

@unsafe
function emitSubSpImm(b: Buf, bytes: i32): void {
  if (bytes <= 0) return;
  if (bytes <= 4095) {
    emitSubImm12(b, GPR_SP, GPR_SP, bytes);
  } else {
    emitMovImm64(b, GPR_X16, bytes as i64);
    aU32(b, 0xCB2063FF | (GPR_X16 << 16)); // sub sp, sp, x16
  }
}

@unsafe
function emitCmpRR(b: Buf, is64: bool, rn: i32, rm: i32): void {
  if (is64) aU32(b, 0xEB00001F | (rm << 16) | (rn << 5));
  else aU32(b, 0x6B00001F | (rm << 16) | (rn << 5));
}

@unsafe
function emitCmpImm12(b: Buf, is64: bool, rn: i32, imm12: i32): void {
  if (is64) aU32(b, 0xF100001F | ((imm12 & 0xFFF) << 10) | (rn << 5));
  else aU32(b, 0x7100001F | ((imm12 & 0xFFF) << 10) | (rn << 5));
}

@unsafe
function emitCset(b: Buf, rd: i32, cond: i32): void {
  aU32(b, 0x9A9F07E0 | (((cond ^ 1) & 0xF) << 12) | rd);
}

@unsafe
function emitCsel(b: Buf, rd: i32, rn: i32, rm: i32, cond: i32): void {
  aU32(b, 0x9A800000 | (rm << 16) | ((cond & 0xF) << 12) | (rn << 5) | rd);
}

@unsafe
function emitFcsel(b: Buf, dd: i32, dn: i32, dm: i32, cond: i32): void {
  aU32(b, 0x1E600C00 | (dm << 16) | ((cond & 0xF) << 12) | (dn << 5) | dd);
}

@unsafe
function emitFmovDD(b: Buf, dd: i32, dn: i32): void {
  if (dd == dn) return;
  aU32(b, 0x1E604000 | (dn << 5) | dd);
}

@unsafe
function emitFmovDX(b: Buf, dd: i32, xn: i32): void {
  aU32(b, 0x9E670000 | (xn << 5) | dd);
}

@unsafe
function emitFmovXD(b: Buf, xd: i32, dn: i32): void {
  aU32(b, 0x9E660000 | (dn << 5) | xd);
}

@unsafe
function emitFcmp(b: Buf, dn: i32, dm: i32): void {
  aU32(b, 0x1E602000 | (dm << 16) | (dn << 5));
}

// Loads 64-bit GPR from [base + off]; uses rd itself as address temp if off is out of imm range.
@unsafe
function emitLoadBase64(b: Buf, rd: i32, base: i32, off: i32): void {
  if (off >= 0 && (off & 7) == 0 && (off >> 3) <= 4095) {
    aU32(b, 0xF9400000 | ((off >> 3) << 10) | (base << 5) | rd);
  } else if (off >= -256 && off <= 255) {
    aU32(b, 0xF8400000 | ((off & 0x1FF) << 12) | (base << 5) | rd);
  } else {
    emitMovImm64(b, rd, off as i64);
    aU32(b, 0x8B000000 | (rd << 16) | (base << 5) | rd);
    aU32(b, 0xF9400000 | (rd << 5) | rd);
  }
}

// Stores 64-bit GPR rs (must not be x16 if off is out of range) to [base + off].
@unsafe
function emitStoreBase64(b: Buf, rs: i32, base: i32, off: i32): void {
  if (off >= 0 && (off & 7) == 0 && (off >> 3) <= 4095) {
    aU32(b, 0xF9000000 | ((off >> 3) << 10) | (base << 5) | rs);
  } else if (off >= -256 && off <= 255) {
    aU32(b, 0xF8000000 | ((off & 0x1FF) << 12) | (base << 5) | rs);
  } else {
    emitMovImm64(b, GPR_X16, off as i64);
    aU32(b, 0x8B100010 | (base << 5)); // add x16, base, x16
    aU32(b, 0xF9000200 | rs);          // str rs, [x16]
  }
}

@unsafe
function emitLoadBaseF64(b: Buf, dd: i32, base: i32, off: i32): void {
  if (off >= 0 && (off & 7) == 0 && (off >> 3) <= 4095) {
    aU32(b, 0xFD400000 | ((off >> 3) << 10) | (base << 5) | dd);
  } else if (off >= -256 && off <= 255) {
    aU32(b, 0xFC400000 | ((off & 0x1FF) << 12) | (base << 5) | dd);
  } else {
    emitLoadBase64(b, GPR_X17, base, off);
    emitFmovDX(b, dd, GPR_X17);
  }
}

@unsafe
function emitStoreBaseF64(b: Buf, ds: i32, base: i32, off: i32): void {
  if (off >= 0 && (off & 7) == 0 && (off >> 3) <= 4095) {
    aU32(b, 0xFD000000 | ((off >> 3) << 10) | (base << 5) | ds);
  } else if (off >= -256 && off <= 255) {
    aU32(b, 0xFC000000 | ((off & 0x1FF) << 12) | (base << 5) | ds);
  } else {
    emitMovImm64(b, GPR_X16, off as i64);
    aU32(b, 0x8B100010 | (base << 5)); // add x16, base, x16
    aU32(b, 0xFD000200 | ds);          // str ds, [x16]
  }
}

// ---------- Value Location & Move Helpers ----------

@unsafe
function is64BitType(ty: i32): bool {
  return ty == TY_I64 || ty == TY_U64 || ty == TY_USIZE || ty == TY_F64 || isPtrType(ty);
}

@unsafe
function isConstI64Val(f: SsaFunc, v: i32): bool {
  if (v < 0 || v >= f.valCount) return false;
  if ((f.valFlagsPtr[v] & VF_CONST) == 0) return false;
  let ty: i32 = f.valTypePtr[v];
  return ty != TY_F64 && ty != TY_F32;
}

@unsafe
function valLoc(ctx: EmitCtx, v: i32): i32 {
  if (v < 0 || v >= ctx.f.valCount) return -1;
  let loc: i32 = ctx.ra.valLocPtr[v];
  if (loc >= 0) {
    if (ctx.ra.valIsFpPtr[v] != 0) return LOC_FP_BASE + (loc & 15);
    return loc & 31;
  }
  let slot: i32 = -(loc + 1);
  if (slot >= 0 && slot < ctx.ra.spillSlotCount) {
    return LOC_SPILL_BASE + slot;
  }
  return -1;
}

function isGprLoc(loc: i32): bool { return loc >= 0 && loc < 32; }
function isFpLoc(loc: i32): bool { return loc >= LOC_FP_BASE && loc < LOC_SPILL_BASE; }
function isSpillLoc(loc: i32): bool { return loc >= LOC_SPILL_BASE; }

@unsafe
function locSpillOff(ctx: EmitCtx, loc: i32): i32 {
  let slot: i32 = loc - LOC_SPILL_BASE;
  return -(ctx.spillBaseOff + (slot + 1) * 8);
}

// Moves a 64-bit value between any two unified locations.
// Uses x17 (and x16 for large spill offsets); never touches d17 so parallel-copy cycle breaking via d17 is safe.
@unsafe
function emitLocMove(ctx: EmitCtx, dstLoc: i32, srcLoc: i32): void {
  if (dstLoc < 0 || srcLoc < 0 || dstLoc == srcLoc) return;
  let b: Buf = ctx.b;

  if (isGprLoc(dstLoc) && isGprLoc(srcLoc)) {
    emitMovRR(b, dstLoc, srcLoc);
  } else if (isGprLoc(dstLoc) && isSpillLoc(srcLoc)) {
    emitLoadBase64(b, dstLoc, GPR_X29, locSpillOff(ctx, srcLoc));
  } else if (isSpillLoc(dstLoc) && isGprLoc(srcLoc)) {
    emitStoreBase64(b, srcLoc, GPR_X29, locSpillOff(ctx, dstLoc));
  } else if (isFpLoc(dstLoc) && isFpLoc(srcLoc)) {
    emitFmovDD(b, dstLoc - LOC_FP_BASE, srcLoc - LOC_FP_BASE);
  } else if (isFpLoc(dstLoc) && isSpillLoc(srcLoc)) {
    emitLoadBaseF64(b, dstLoc - LOC_FP_BASE, GPR_X29, locSpillOff(ctx, srcLoc));
  } else if (isSpillLoc(dstLoc) && isFpLoc(srcLoc)) {
    emitStoreBaseF64(b, srcLoc - LOC_FP_BASE, GPR_X29, locSpillOff(ctx, dstLoc));
  } else if (isFpLoc(dstLoc) && isGprLoc(srcLoc)) {
    emitFmovDX(b, dstLoc - LOC_FP_BASE, srcLoc);
  } else if (isGprLoc(dstLoc) && isFpLoc(srcLoc)) {
    emitFmovXD(b, dstLoc, srcLoc - LOC_FP_BASE);
  } else if (isSpillLoc(dstLoc) && isSpillLoc(srcLoc)) {
    emitLoadBase64(b, GPR_X17, GPR_X29, locSpillOff(ctx, srcLoc));
    emitStoreBase64(b, GPR_X17, GPR_X29, locSpillOff(ctx, dstLoc));
  }
}

@unsafe
function ensureValInGpr(ctx: EmitCtx, v: i32, scratchGpr: i32): i32 {
  let loc: i32 = valLoc(ctx, v);
  if (loc < 0) return scratchGpr;
  if (isGprLoc(loc)) return loc;
  emitLocMove(ctx, scratchGpr, loc);
  return scratchGpr;
}

@unsafe
function ensureValInFp(ctx: EmitCtx, v: i32, scratchD: i32): i32 {
  let loc: i32 = valLoc(ctx, v);
  if (loc < 0) return scratchD;
  if (isFpLoc(loc)) return loc - LOC_FP_BASE;
  emitLocMove(ctx, LOC_FP_BASE + scratchD, loc);
  return scratchD;
}

// ---------- Parallel Copy Resolver ----------

@unsafe
function ensurePcCap(ctx: EmitCtx, need: i32): void {
  if (need <= ctx.pcCap) return;
  let nc: i32 = ctx.pcCap * 2;
  while (nc < need) nc *= 2;
  ctx.pcDst = alloc(nc * 4) as ptr<i32>;
  ctx.pcSrc = alloc(nc * 4) as ptr<i32>;
  ctx.pcCap = nc;
}

@unsafe
function emitParallelCopies(ctx: EmitCtx, count: i32): void {
  let rem: i32 = 0;
  for (let i: i32 = 0; i < count; i++) {
    let d: i32 = ctx.pcDst[i];
    let s: i32 = ctx.pcSrc[i];
    if (d >= 0 && s >= 0 && d != s) {
      ctx.pcDst[rem] = d;
      ctx.pcSrc[rem] = s;
      rem += 1;
    }
  }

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
      emitLocMove(ctx, ctx.pcDst[readyIdx], ctx.pcSrc[readyIdx]);
      rem -= 1;
      if (readyIdx < rem) {
        ctx.pcDst[readyIdx] = ctx.pcDst[rem];
        ctx.pcSrc[readyIdx] = ctx.pcSrc[rem];
      }
    } else {
      // Break cycle via reserved scratch d17 (bit-exact 64-bit, never clobbered by emitLocMove).
      let origSrc: i32 = ctx.pcSrc[0];
      let scratchLoc: i32 = LOC_FP_BASE + FP_D17;
      emitLocMove(ctx, scratchLoc, origSrc);
      for (let j: i32 = 0; j < rem; j++) {
        if (ctx.pcSrc[j] == origSrc) {
          ctx.pcSrc[j] = scratchLoc;
        }
      }
    }
  }
}

@unsafe
function edgeHasNonTrivialCopy(ctx: EmitCtx, targetBlkId: i32, argStart: i32, argCount: i32): bool {
  if (argCount <= 0 || targetBlkId < 0) return false;
  let f: SsaFunc = ctx.f;
  let tblk: SsaBlock = ssaBlockPtr(f, targetBlkId) as SsaBlock;
  let n: i32 = argCount if argCount < tblk.paramCount else tblk.paramCount;
  for (let i: i32 = 0; i < n; i++) {
    let dstVal: i32 = f.blockParamsPtr[tblk.paramStart + i];
    let srcVal: i32 = f.jmpArgsPtr[argStart + i];
    let dLoc: i32 = valLoc(ctx, dstVal);
    let sLoc: i32 = valLoc(ctx, srcVal);
    if (dLoc >= 0 && sLoc >= 0 && dLoc != sLoc) return true;
  }
  return false;
}

@unsafe
function emitEdgeCopies(ctx: EmitCtx, targetBlkId: i32, argStart: i32, argCount: i32): void {
  if (argCount <= 0 || targetBlkId < 0) return;
  let f: SsaFunc = ctx.f;
  let tblk: SsaBlock = ssaBlockPtr(f, targetBlkId) as SsaBlock;
  let n: i32 = argCount if argCount < tblk.paramCount else tblk.paramCount;
  if (n <= 0) return;
  ensurePcCap(ctx, n);
  for (let i: i32 = 0; i < n; i++) {
    let dstVal: i32 = f.blockParamsPtr[tblk.paramStart + i];
    let srcVal: i32 = f.jmpArgsPtr[argStart + i];
    ctx.pcDst[i] = valLoc(ctx, dstVal);
    ctx.pcSrc[i] = valLoc(ctx, srcVal);
  }
  emitParallelCopies(ctx, n);
}

// ---------- Block Jump Patching ----------

@unsafe
function addBlkJmpPatch(ctx: EmitCtx, patchOff: i32, targetBlk: i32, isCond: i32): void {
  if (ctx.jmpPatchCount >= ctx.jmpPatchCap) {
    let nc: i32 = ctx.jmpPatchCap * 2;
    let np: ptr<i32> = alloc(nc * 4) as ptr<i32>;
    let nt: ptr<i32> = alloc(nc * 4) as ptr<i32>;
    let ni: ptr<i32> = alloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < ctx.jmpPatchCount; i++) {
      np[i] = ctx.jmpPatches[i];
      nt[i] = ctx.jmpTargets[i];
      ni[i] = ctx.jmpIsCond[i];
    }
    ctx.jmpPatches = np;
    ctx.jmpTargets = nt;
    ctx.jmpIsCond = ni;
    ctx.jmpPatchCap = nc;
  }
  let idx: i32 = ctx.jmpPatchCount;
  ctx.jmpPatches[idx] = patchOff;
  ctx.jmpTargets[idx] = targetBlk;
  ctx.jmpIsCond[idx] = isCond;
  ctx.jmpPatchCount = idx + 1;
}

@unsafe
function emitJmpBlk(ctx: EmitCtx, targetBlk: i32): void {
  let pOff: i32 = aLen(ctx.b);
  aU32(ctx.b, 0x14000000); // b 0
  addBlkJmpPatch(ctx, pOff, targetBlk, 0);
}

@unsafe
function emitCbzWord(b: Buf, reg: i32, is64: bool, nonZero: bool): void {
  let op: i32 = (0xB5000000 if nonZero else 0xB4000000) if is64 else (0x35000000 if nonZero else 0x34000000);
  aU32(b, op | reg);
}

@unsafe
function emitCbzBlk(ctx: EmitCtx, reg: i32, is64: bool, nonZero: bool, targetBlk: i32): void {
  let pOff: i32 = aLen(ctx.b);
  emitCbzWord(ctx.b, reg, is64, nonZero);
  addBlkJmpPatch(ctx, pOff, targetBlk, 1);
}

// ---------- Prologue & Epilogue ----------

@unsafe
function emitPrologue(ctx: EmitCtx): void {
  if (ctx.hasFrame == 0) return;
  let b: Buf = ctx.b;
  aU32(b, 0xA9BF7BFD); // stp x29, x30, [sp, #-16]!
  aU32(b, 0x910003FD); // mov x29, sp
  emitSubSpImm(b, ctx.frameBytes);
  for (let i: i32 = 0; i < ctx.savedGprCount; i++) {
    emitStoreBase64(b, ctx.savedGprs[i], GPR_X29, -((i + 1) * 8));
  }
  for (let i: i32 = 0; i < ctx.savedFpCount; i++) {
    emitStoreBaseF64(b, ctx.savedFps[i], GPR_X29, -(ctx.fpSaveBaseOff + (i + 1) * 8));
  }
}

@unsafe
function emitEpilogue(ctx: EmitCtx): void {
  let b: Buf = ctx.b;
  if (ctx.hasFrame == 0) {
    aU32(b, 0xD65F03C0); // ret
    return;
  }
  for (let i: i32 = 0; i < ctx.savedFpCount; i++) {
    emitLoadBaseF64(b, ctx.savedFps[i], GPR_X29, -(ctx.fpSaveBaseOff + (i + 1) * 8));
  }
  for (let i: i32 = 0; i < ctx.savedGprCount; i++) {
    emitLoadBase64(b, ctx.savedGprs[i], GPR_X29, -((i + 1) * 8));
  }
  if (ctx.frameBytes > 0) {
    aU32(b, 0x910003BF); // mov sp, x29
  }
  aU32(b, 0xA8C17BFD); // ldp x29, x30, [sp], #16
  aU32(b, 0xD65F03C0); // ret
}

// ---------- Condition Code Mapping ----------

function mapIntCondA64(cc: i32): i32 {
  if (cc == CC_EQ) return COND_EQ;
  if (cc == CC_NE) return COND_NE;
  if (cc == CC_LT) return COND_LT;
  if (cc == CC_LE) return COND_LE;
  if (cc == CC_GT) return COND_GT;
  return COND_GE;
}

function flipCmpCc(cc: i32): i32 {
  if (cc == CC_LT) return CC_GT;
  if (cc == CC_LE) return CC_GE;
  if (cc == CC_GT) return CC_LT;
  if (cc == CC_GE) return CC_LE;
  return cc;
}

function mapFloatCondA64(cc: i32): i32 {
  // Ordered IEEE-754 conditions after FCMP Dn, Dm (Unordered has N=0, Z=0, C=1, V=1):
  if (cc == CC_EQ) return COND_EQ; // Z==1
  if (cc == CC_NE) return COND_NE; // Z==0
  if (cc == CC_LT) return COND_MI; // N==1 (false on NaN)
  if (cc == CC_LE) return COND_LS; // C==0 || Z==1 (false on NaN)
  if (cc == CC_GT) return COND_GT; // Z==0 && N==V (false on NaN)
  return COND_GE;                  // N==V (false on NaN)
}

// ---------- Memory Load/Store Emitter ----------

function memAccessSize(memTy: i32): i32 {
  if (memTy == TY_U8 || memTy == TY_I8) return 1;
  if (memTy == TY_U16 || memTy == TY_I16) return 2;
  if (memTy == TY_F64 || memTy == TY_I64 || memTy == TY_U64) return 8;
  return 4;
}

function memAccessShift(sz: i32): i32 {
  if (sz == 8) return 3;
  if (sz == 4) return 2;
  if (sz == 2) return 1;
  return 0;
}

// Returns base prefix (bits 31:22) for AArch64 load/store instructions.
function memImmBasePrefix(memTy: i32, isStore: bool, isFpTransfer: bool): i32 {
  if (memTy == TY_F64) return 0xFC000000 if isStore else 0xFC400000;
  if (memTy == TY_F32) return 0xBC000000 if isStore else 0xBC400000;
  if (isFpTransfer) return 0xFC000000 if isStore else 0xFC400000;
  if (memTy == TY_U8) return 0x38000000 if isStore else 0x38400000;
  if (memTy == TY_I8) return 0x38000000 if isStore else 0x38800000;
  if (memTy == TY_U16) return 0x78000000 if isStore else 0x78400000;
  if (memTy == TY_I16) return 0x78000000 if isStore else 0x78800000;
  if (memTy == TY_I64 || memTy == TY_U64) return 0xF8000000 if isStore else 0xF8400000;
  if (memTy == TY_USIZE || memTy == TY_U32 || isPtrType(memTy) || memTy >= TY_STRUCT_BASE) {
    return 0xB8000000 if isStore else 0xB8400000;
  }
  // Signed 32-bit default (TY_I32, TY_BOOL, etc.): str w on store, ldrsw x on load
  return 0xB8000000 if isStore else 0xB8800000;
}

@unsafe
function emitMemAccessImm(b: Buf, memTy: i32, isStore: bool, isFpTransfer: bool, rt: i32, base: i32, disp: i32): void {
  let sz: i32 = memAccessSize(memTy);
  let shift: i32 = memAccessShift(sz);
  let prefix: i32 = memImmBasePrefix(memTy, isStore, isFpTransfer);

  if (disp >= 0 && (disp & (sz - 1)) == 0 && (disp >> shift) <= 4095) {
    // Unsigned scaled 12-bit offset: bit 24 set (+0x01000000)
    aU32(b, (prefix | 0x01000000) | ((disp >> shift) << 10) | (base << 5) | rt);
    return;
  }
  if (disp >= -256 && offFitsSimm9(disp)) {
    aU32(b, prefix | ((disp & 0x1FF) << 12) | (base << 5) | rt);
    return;
  }
  if (base != GPR_X16) {
    emitMovImm64(b, GPR_X16, disp as i64);
    aU32(b, 0x8B100010 | (base << 5)); // add x16, base, x16
  } else {
    // base is x16; x17 is safe here because OP_LOAD writes rt after address and OP_STORE resolves large disp before loading val
    emitMovImm64(b, GPR_X17, disp as i64);
    aU32(b, 0x8B110210); // add x16, x16, x17
  }
  aU32(b, (prefix | 0x01000000) | (GPR_X16 << 5) | rt);
}

function offFitsSimm9(v: i32): bool {
  return v >= -256 && v <= 255;
}

@unsafe
function emitMemAccessRegIdx(b: Buf, memTy: i32, isStore: bool, isFpTransfer: bool, rt: i32, base: i32, idx: i32, scale: i32): void {
  let prefix: i32 = memImmBasePrefix(memTy, isStore, isFpTransfer);
  let sBit: i32 = 1 if scale > 1 else 0;
  // Register-offset: bit 21 = 1, option = 011 (UXTX/LSL), S = sBit, bits 11:10 = 10 -> 0x00206800
  aU32(b, prefix | 0x00206800 | (idx << 16) | (sBit << 12) | (base << 5) | rt);
}

// Computes effective [base + idx * scale + disp] into GPR_X16 (clobbers x16, x17).
@unsafe
function computeEffectiveAddrToX16(ctx: EmitCtx, baseVal: i32, idxVal: i32, scale: i32, disp: i32): void {
  let b: Buf = ctx.b;
  let baseGpr: i32 = ensureValInGpr(ctx, baseVal, GPR_X16);
  if (baseGpr != GPR_X16) emitMovRR(b, GPR_X16, baseGpr);

  if (idxVal >= 0) {
    let idxGpr: i32 = ensureValInGpr(ctx, idxVal, GPR_X17);
    if (scale <= 1) {
      aU32(b, 0x8B000210 | (idxGpr << 16)); // add x16, x16, idxGpr
    } else if (scale == 2 || scale == 4 || scale == 8) {
      let sh: i32 = memAccessShift(scale);
      // add x16, x16, idxGpr, lsl #sh
      aU32(b, 0x8B000210 | (idxGpr << 16) | (sh << 10));
    } else {
      if (idxGpr == GPR_X17) {
        emitFmovDX(b, FP_D16, GPR_X16);
        emitMovImm64(b, GPR_X16, scale as i64);
        aU32(b, 0x9B007C00 | (GPR_X16 << 16) | (GPR_X17 << 5) | GPR_X17); // mul x17, x17, x16
        emitFmovXD(b, GPR_X16, FP_D16);
        aU32(b, 0x8B110210); // add x16, x16, x17
      } else {
        emitMovImm64(b, GPR_X17, scale as i64);
        aU32(b, 0x9B007C00 | (GPR_X17 << 16) | (idxGpr << 5) | GPR_X17); // mul x17, idxGpr, x17
        aU32(b, 0x8B110210); // add x16, x16, x17
      }
    }
  }

  if (disp != 0) {
    if (disp > 0 && disp <= 4095) {
      emitAddImm12(b, GPR_X16, GPR_X16, disp);
    } else if (disp < 0 && disp >= -4095) {
      emitSubImm12(b, GPR_X16, GPR_X16, -disp);
    } else {
      emitMovImm64(b, GPR_X17, disp as i64);
      aU32(b, 0x8B110210); // add x16, x16, x17
    }
  }
}

@unsafe
function emitLoadInst(ctx: EmitCtx, inst: SsaInst): void {
  let b: Buf = ctx.b;
  let dstLoc: i32 = valLoc(ctx, inst.dstVal);
  if (dstLoc < 0) return;

  let memTy: i32 = inst.ty;
  let auxTy: i32 = inst.aux & 65535;
  if (auxTy != 0) memTy = auxTy;
  let scale: i32 = (inst.aux >> 16) & 65535;
  if (scale <= 0) scale = 1;
  let disp: i32 = inst.imm64 as i32;
  let sz: i32 = memAccessSize(memTy);

  let isFpDst: bool = isFpLoc(dstLoc);
  let targetReg: i32 = 0;
  let isFpTransfer: bool = false;
  if (memTy == TY_F32) {
    targetReg = (dstLoc - LOC_FP_BASE) if isFpDst else FP_D16;
    isFpTransfer = true;
  } else if (memTy == TY_F64) {
    targetReg = (dstLoc - LOC_FP_BASE) if isFpDst else (dstLoc if isGprLoc(dstLoc) else GPR_X17);
    isFpTransfer = isFpDst;
  } else {
    targetReg = dstLoc if isGprLoc(dstLoc) else GPR_X17;
  }

  if (inst.arg1 < 0) {
    let baseGpr: i32 = ensureValInGpr(ctx, inst.arg0, GPR_X16);
    emitMemAccessImm(b, memTy, false, isFpTransfer, targetReg, baseGpr, disp);
  } else {
    let baseLoc: i32 = valLoc(ctx, inst.arg0);
    let idxLoc: i32 = valLoc(ctx, inst.arg1);
    if (disp == 0 && (scale == 1 || scale == sz) && isGprLoc(baseLoc) && isGprLoc(idxLoc)) {
      emitMemAccessRegIdx(b, memTy, false, isFpTransfer, targetReg, baseLoc, idxLoc, scale);
    } else {
      computeEffectiveAddrToX16(ctx, inst.arg0, inst.arg1, scale, disp);
      emitMemAccessImm(b, memTy, false, isFpTransfer, targetReg, GPR_X16, 0);
    }
  }

  if (memTy == TY_F32) {
    aU32(b, 0x1E22C000 | (targetReg << 5) | targetReg); // fcvt d_target, s_target
    if (!isFpDst) emitLocMove(ctx, dstLoc, LOC_FP_BASE + FP_D16);
  } else if (memTy == TY_F64) {
    if (!isFpDst && !isGprLoc(dstLoc)) emitLocMove(ctx, dstLoc, GPR_X17);
  } else {
    if (!isGprLoc(dstLoc)) emitLocMove(ctx, dstLoc, GPR_X17);
  }
}

@unsafe
function emitStoreInst(ctx: EmitCtx, inst: SsaInst): void {
  let b: Buf = ctx.b;
  let memTy: i32 = inst.ty;
  let auxTy: i32 = inst.aux & 65535;
  if (auxTy != 0) memTy = auxTy;
  let scale: i32 = (inst.aux >> 16) & 65535;
  if (scale <= 0) scale = 1;
  let disp: i32 = inst.imm64 as i32;
  let sz: i32 = memAccessSize(memTy);

  let valL: i32 = valLoc(ctx, inst.arg2);
  if (valL < 0) return;

  // Fast path: direct imm or scaled index without clobbering x16/x17 before value load
  let baseLoc: i32 = valLoc(ctx, inst.arg0);
  let idxLoc: i32 = valLoc(ctx, inst.arg1) if inst.arg1 >= 0 else -1;

  let canDirectImm: bool =
    inst.arg1 < 0 &&
    isGprLoc(baseLoc) &&
    ((disp >= 0 && (disp & (sz - 1)) == 0 && (disp >> memAccessShift(sz)) <= 4095) || offFitsSimm9(disp));
  let canDirectIdx: bool =
    inst.arg1 >= 0 && disp == 0 && (scale == 1 || scale == sz) && isGprLoc(baseLoc) && isGprLoc(idxLoc);

  let addrReg: i32 = GPR_X16;
  if (!canDirectImm && !canDirectIdx) {
    // Compute final address into x16 first (may use x17), then load val into x17/d17 afterwards.
    computeEffectiveAddrToX16(ctx, inst.arg0, inst.arg1, scale, disp);
    disp = 0;
  } else if (canDirectImm) {
    addrReg = baseLoc;
  }

  if (memTy == TY_F32) {
    let srcD: i32 = ensureValInFp(ctx, inst.arg2, FP_D17);
    aU32(b, 0x1E624000 | (srcD << 5) | FP_D17); // fcvt s17, d_src
    if (canDirectIdx) emitMemAccessRegIdx(b, memTy, true, true, FP_D17, baseLoc, idxLoc, scale);
    else emitMemAccessImm(b, memTy, true, true, FP_D17, addrReg, disp);
    return;
  }

  if (memTy == TY_F64) {
    if (isFpLoc(valL)) {
      let srcD: i32 = valL - LOC_FP_BASE;
      if (canDirectIdx) emitMemAccessRegIdx(b, memTy, true, true, srcD, baseLoc, idxLoc, scale);
      else emitMemAccessImm(b, memTy, true, true, srcD, addrReg, disp);
      return;
    }
    let srcGpr: i32 = ensureValInGpr(ctx, inst.arg2, GPR_X17);
    if (canDirectIdx) emitMemAccessRegIdx(b, memTy, true, false, srcGpr, baseLoc, idxLoc, scale);
    else emitMemAccessImm(b, memTy, true, false, srcGpr, addrReg, disp);
    return;
  }

  let srcGpr: i32 = ensureValInGpr(ctx, inst.arg2, GPR_X17);
  if (canDirectIdx) emitMemAccessRegIdx(b, memTy, true, false, srcGpr, baseLoc, idxLoc, scale);
  else emitMemAccessImm(b, memTy, true, false, srcGpr, addrReg, disp);
}

// ---------- Instruction Emitters ----------

@unsafe
function emitConstInst(ctx: EmitCtx, dstLoc: i32, bits: i64): void {
  let b: Buf = ctx.b;
  if (isGprLoc(dstLoc)) {
    emitMovImm64(b, dstLoc, bits);
  } else if (isFpLoc(dstLoc)) {
    let dd: i32 = dstLoc - LOC_FP_BASE;
    if (bits == (0i64)) {
      emitFmovDX(b, dd, GPR_SP); // fmov dd, xzr
    } else {
      emitMovImm64(b, GPR_X16, bits);
      emitFmovDX(b, dd, GPR_X16);
    }
  } else if (isSpillLoc(dstLoc)) {
    let off: i32 = locSpillOff(ctx, dstLoc);
    if (bits == (0i64)) {
      emitStoreBase64(b, GPR_SP, GPR_X29, off); // str xzr, [x29, #off]
    } else {
      emitMovImm64(b, GPR_X17, bits);
      emitStoreBase64(b, GPR_X17, GPR_X29, off);
    }
  }
}

@unsafe
function emitBinaryAlu(ctx: EmitCtx, inst: SsaInst): void {
  let f: SsaFunc = ctx.f;
  let b: Buf = ctx.b;
  let op: i32 = inst.op;
  let dstLoc: i32 = valLoc(ctx, inst.dstVal);
  if (dstLoc < 0) return;

  let rd: i32 = dstLoc if isGprLoc(dstLoc) else GPR_X17;
  let isComm: bool = op == OP_ADD || op == OP_AND || op == OP_OR || op == OP_XOR;

  // Immediate folding for ADD/SUB with 12-bit unsigned imm
  if (op == OP_ADD || op == OP_SUB) {
    if (isConstI64Val(f, inst.arg1)) {
      let c1: i64 = f.valConstPtr[inst.arg1];
      if (c1 >= (0i64) && c1 <= (4095i64)) {
        let rn: i32 = ensureValInGpr(ctx, inst.arg0, GPR_X16);
        if (op == OP_ADD) emitAddImm12(b, rd, rn, c1 as i32);
        else emitSubImm12(b, rd, rn, c1 as i32);
        if (!isGprLoc(dstLoc)) emitLocMove(ctx, dstLoc, GPR_X17);
        return;
      }
    }
    if (isComm && isConstI64Val(f, inst.arg0)) {
      let c0: i64 = f.valConstPtr[inst.arg0];
      if (c0 >= (0i64) && c0 <= (4095i64)) {
        let rn: i32 = ensureValInGpr(ctx, inst.arg1, GPR_X16);
        emitAddImm12(b, rd, rn, c0 as i32);
        if (!isGprLoc(dstLoc)) emitLocMove(ctx, dstLoc, GPR_X17);
        return;
      }
    }
  }

  let rn: i32 = ensureValInGpr(ctx, inst.arg0, GPR_X16);
  let rm: i32 = ensureValInGpr(ctx, inst.arg1, GPR_X17);

  if (op == OP_ADD) aU32(b, 0x8B000000 | (rm << 16) | (rn << 5) | rd);
  else if (op == OP_SUB) aU32(b, 0xCB000000 | (rm << 16) | (rn << 5) | rd);
  else if (op == OP_MUL) aU32(b, 0x9B007C00 | (rm << 16) | (rn << 5) | rd);
  else if (op == OP_SDIV) aU32(b, 0x9AC00C00 | (rm << 16) | (rn << 5) | rd);
  else if (op == OP_AND) aU32(b, 0x8A000000 | (rm << 16) | (rn << 5) | rd);
  else if (op == OP_OR) aU32(b, 0xAA000000 | (rm << 16) | (rn << 5) | rd);
  else if (op == OP_XOR) aU32(b, 0xCA000000 | (rm << 16) | (rn << 5) | rd);

  if (!isGprLoc(dstLoc)) emitLocMove(ctx, dstLoc, GPR_X17);
}

@unsafe
function emitSremInst(ctx: EmitCtx, inst: SsaInst): void {
  let b: Buf = ctx.b;
  let dstLoc: i32 = valLoc(ctx, inst.dstVal);
  if (dstLoc < 0) return;

  let rn: i32 = ensureValInGpr(ctx, inst.arg0, GPR_X16);
  let rm: i32 = ensureValInGpr(ctx, inst.arg1, GPR_X17);
  let rd: i32 = dstLoc if isGprLoc(dstLoc) else GPR_X17;

  if (rn != GPR_X16 && rm != GPR_X16) {
    aU32(b, 0x9AC00C00 | (rm << 16) | (rn << 5) | GPR_X16); // sdiv x16, rn, rm
    aU32(b, 0x9B008000 | (rm << 16) | (rn << 10) | (GPR_X16 << 5) | rd); // msub rd, x16, rm, rn
  } else if (rn != GPR_X17 && rm != GPR_X17) {
    aU32(b, 0x9AC00C00 | (rm << 16) | (rn << 5) | GPR_X17); // sdiv x17, rn, rm
    aU32(b, 0x9B008000 | (rm << 16) | (rn << 10) | (GPR_X17 << 5) | rd); // msub rd, x17, rm, rn
  } else if (isGprLoc(dstLoc) && dstLoc != rn && dstLoc != rm) {
    aU32(b, 0x9AC00C00 | (rm << 16) | (rn << 5) | rd); // sdiv rd, rn, rm
    aU32(b, 0x9B008000 | (rm << 16) | (rn << 10) | (rd << 5) | rd); // msub rd, rd, rm, rn
  } else {
    // Rare: both operands spilled and dst is spilled (or overlaps); preserve x19 briefly on stack
    emitSubSpImm(b, 16);
    emitStoreBase64(b, 19, GPR_SP, 0);
    aU32(b, 0x9AC00C00 | (rm << 16) | (rn << 5) | 19); // sdiv x19, rn, rm
    aU32(b, 0x9B008000 | (rm << 16) | (rn << 10) | (19 << 5) | rd); // msub rd, x19, rm, rn
    emitLoadBase64(b, 19, GPR_SP, 0);
    emitAddSpImm(b, 16);
  }

  if (!isGprLoc(dstLoc)) emitLocMove(ctx, dstLoc, GPR_X17);
}

@unsafe
function emitShiftInst(ctx: EmitCtx, inst: SsaInst): void {
  let f: SsaFunc = ctx.f;
  let b: Buf = ctx.b;
  let dstLoc: i32 = valLoc(ctx, inst.dstVal);
  if (dstLoc < 0) return;

  let rn: i32 = ensureValInGpr(ctx, inst.arg0, GPR_X16);
  let rd: i32 = dstLoc if isGprLoc(dstLoc) else GPR_X17;

  if (isConstI64Val(f, inst.arg1)) {
    let imm: i64 = f.valConstPtr[inst.arg1];
    if (imm >= (0i64) && imm < (64i64)) {
      let sh: i32 = imm as i32;
      if (sh == 0) {
        emitMovRR(b, rd, rn);
      } else if (inst.op == OP_SHL) {
        let immr: i32 = (64 - sh) & 63;
        let imms: i32 = 63 - sh;
        aU32(b, 0xD3400000 | (immr << 16) | (imms << 10) | (rn << 5) | rd); // ubfm (lsl)
      } else {
        aU32(b, 0x9340FC00 | (sh << 16) | (rn << 5) | rd); // sbfm (asr)
      }
      if (!isGprLoc(dstLoc)) emitLocMove(ctx, dstLoc, GPR_X17);
      return;
    }
  }

  let rm: i32 = ensureValInGpr(ctx, inst.arg1, GPR_X17);
  if (inst.op == OP_SHL) aU32(b, 0x9AC02000 | (rm << 16) | (rn << 5) | rd); // lslv
  else aU32(b, 0x9AC02800 | (rm << 16) | (rn << 5) | rd);                   // asrv
  if (!isGprLoc(dstLoc)) emitLocMove(ctx, dstLoc, GPR_X17);
}

@unsafe
function emitFpBinInst(ctx: EmitCtx, inst: SsaInst, baseOp: i32): void {
  let b: Buf = ctx.b;
  let dstLoc: i32 = valLoc(ctx, inst.dstVal);
  if (dstLoc < 0) return;

  let dn: i32 = ensureValInFp(ctx, inst.arg0, FP_D16);
  let dm: i32 = ensureValInFp(ctx, inst.arg1, FP_D17);
  let dd: i32 = (dstLoc - LOC_FP_BASE) if isFpLoc(dstLoc) else FP_D17;

  aU32(b, baseOp | (dm << 16) | (dn << 5) | dd);
  if (!isFpLoc(dstLoc)) emitLocMove(ctx, dstLoc, LOC_FP_BASE + FP_D17);
}

@unsafe
function emitFmaInst(ctx: EmitCtx, inst: SsaInst): void {
  let b: Buf = ctx.b;
  let dstLoc: i32 = valLoc(ctx, inst.dstVal);
  if (dstLoc < 0) return;

  let l0: i32 = valLoc(ctx, inst.arg0);
  let l1: i32 = valLoc(ctx, inst.arg1);
  let l2: i32 = valLoc(ctx, inst.arg2);
  let dd: i32 = (dstLoc - LOC_FP_BASE) if isFpLoc(dstLoc) else FP_D17;

  let nonFpCount: i32 = (0 if isFpLoc(l0) else 1) + (0 if isFpLoc(l1) else 1) + (0 if isFpLoc(l2) else 1);
  if (nonFpCount <= 2) {
    let dn: i32 = (l0 - LOC_FP_BASE) if isFpLoc(l0) else FP_D16;
    if (!isFpLoc(l0)) emitLocMove(ctx, LOC_FP_BASE + dn, l0);
    let nextScratch: i32 = FP_D16 if isFpLoc(l0) else FP_D17;
    let dm: i32 = (l1 - LOC_FP_BASE) if isFpLoc(l1) else nextScratch;
    if (!isFpLoc(l1)) {
      emitLocMove(ctx, LOC_FP_BASE + dm, l1);
      nextScratch = FP_D17;
    }
    let da: i32 = (l2 - LOC_FP_BASE) if isFpLoc(l2) else nextScratch;
    if (!isFpLoc(l2)) emitLocMove(ctx, LOC_FP_BASE + da, l2);

    aU32(b, 0x1F400000 | (dm << 16) | (da << 10) | (dn << 5) | dd); // fmadd dd, dn, dm, da
  } else {
    // All 3 operands spilled/non-FP: preserve d8 briefly to keep exact single-rounding fused fmadd
    emitSubSpImm(b, 16);
    emitStoreBaseF64(b, 8, GPR_SP, 0);
    emitLocMove(ctx, LOC_FP_BASE + FP_D16, l0);
    emitLocMove(ctx, LOC_FP_BASE + FP_D17, l1);
    emitLocMove(ctx, LOC_FP_BASE + 8, l2);
    aU32(b, 0x1F400000 | (FP_D17 << 16) | (8 << 10) | (FP_D16 << 5) | dd);
    emitLoadBaseF64(b, 8, GPR_SP, 0);
    emitAddSpImm(b, 16);
  }

  if (!isFpLoc(dstLoc)) emitLocMove(ctx, dstLoc, LOC_FP_BASE + FP_D17);
}

@unsafe
function emitCmpInst(ctx: EmitCtx, inst: SsaInst): void {
  let f: SsaFunc = ctx.f;
  let b: Buf = ctx.b;
  let dstLoc: i32 = valLoc(ctx, inst.dstVal);
  if (dstLoc < 0) return;

  let is64: bool = inst.imm64 != (0i64);
  let cc: i32 = inst.aux;

  if (isConstI64Val(f, inst.arg1) && f.valConstPtr[inst.arg1] >= (0i64) && f.valConstPtr[inst.arg1] <= (4095i64)) {
    let rn: i32 = ensureValInGpr(ctx, inst.arg0, GPR_X16);
    emitCmpImm12(b, is64, rn, f.valConstPtr[inst.arg1] as i32);
  } else if (isConstI64Val(f, inst.arg0) && f.valConstPtr[inst.arg0] >= (0i64) && f.valConstPtr[inst.arg0] <= (4095i64)) {
    cc = flipCmpCc(cc);
    let rn: i32 = ensureValInGpr(ctx, inst.arg1, GPR_X16);
    emitCmpImm12(b, is64, rn, f.valConstPtr[inst.arg0] as i32);
  } else {
    let rn: i32 = ensureValInGpr(ctx, inst.arg0, GPR_X16);
    let rm: i32 = ensureValInGpr(ctx, inst.arg1, GPR_X17);
    emitCmpRR(b, is64, rn, rm);
  }

  let rd: i32 = dstLoc if isGprLoc(dstLoc) else GPR_X17;
  emitCset(b, rd, mapIntCondA64(cc));
  if (!isGprLoc(dstLoc)) emitLocMove(ctx, dstLoc, GPR_X17);
}

@unsafe
function emitFcmpInst(ctx: EmitCtx, inst: SsaInst): void {
  let b: Buf = ctx.b;
  let dstLoc: i32 = valLoc(ctx, inst.dstVal);
  if (dstLoc < 0) return;

  let dn: i32 = ensureValInFp(ctx, inst.arg0, FP_D16);
  let dm: i32 = ensureValInFp(ctx, inst.arg1, FP_D17);
  emitFcmp(b, dn, dm);

  let rd: i32 = dstLoc if isGprLoc(dstLoc) else GPR_X17;
  emitCset(b, rd, mapFloatCondA64(inst.aux));
  if (!isGprLoc(dstLoc)) emitLocMove(ctx, dstLoc, GPR_X17);
}

@unsafe
function emitSelectInst(ctx: EmitCtx, inst: SsaInst): void {
  let b: Buf = ctx.b;
  let dstLoc: i32 = valLoc(ctx, inst.dstVal);
  if (dstLoc < 0) return;

  let condReg: i32 = ensureValInGpr(ctx, inst.arg0, GPR_X16);
  let is64Cond: bool = is64BitType(ctx.f.valTypePtr[inst.arg0]);
  emitCmpImm12(b, is64Cond, condReg, 0);

  // Note: load/mov instructions below do NOT alter NZCV flags set by CMP above.
  if (ctx.ra.valIsFpPtr[inst.dstVal] != 0 || isFpLoc(dstLoc)) {
    let dt: i32 = ensureValInFp(ctx, inst.arg1, FP_D16);
    let df: i32 = ensureValInFp(ctx, inst.arg2, FP_D17);
    let dd: i32 = (dstLoc - LOC_FP_BASE) if isFpLoc(dstLoc) else FP_D17;
    emitFcsel(b, dd, dt, df, COND_NE);
    if (!isFpLoc(dstLoc)) emitLocMove(ctx, dstLoc, LOC_FP_BASE + FP_D17);
    return;
  }

  let rn: i32 = ensureValInGpr(ctx, inst.arg1, GPR_X16);
  let rm: i32 = ensureValInGpr(ctx, inst.arg2, GPR_X17);
  let rd: i32 = dstLoc if isGprLoc(dstLoc) else GPR_X17;
  emitCsel(b, rd, rn, rm, COND_NE);
  if (!isGprLoc(dstLoc)) emitLocMove(ctx, dstLoc, GPR_X17);
}

@unsafe
function emitCallInst(ctx: EmitCtx, inst: SsaInst): void {
  let f: SsaFunc = ctx.f;
  let b: Buf = ctx.b;
  let st: AState = ctx.st;
  let argStart: i32 = inst.arg0;
  let argc: i32 = inst.arg1;
  let fnIdx: i32 = inst.aux;
  let stackArgs: i32 = (argc - 8) if argc > 8 else 0;
  let stackBytes: i32 = ((stackArgs * 8 + 15) & ~15) if stackArgs > 0 else 0;

  // 1. Outgoing stack args (>8): [sp, #(si - 8) * 8] (x29 keeps spill offsets stable)
  if (stackArgs > 0) {
    emitSubSpImm(b, stackBytes);
    for (let si: i32 = 8; si < argc; si++) {
      let av: i32 = f.callArgsPtr[argStart + si];
      let sLoc: i32 = valLoc(ctx, av);
      let off: i32 = (si - 8) * 8;
      if (isGprLoc(sLoc)) {
        emitStoreBase64(b, sLoc, GPR_SP, off);
      } else if (isFpLoc(sLoc)) {
        emitStoreBaseF64(b, sLoc - LOC_FP_BASE, GPR_SP, off);
      } else if (sLoc >= 0) {
        emitLocMove(ctx, GPR_X17, sLoc);
        emitStoreBase64(b, GPR_X17, GPR_SP, off);
      }
    }
  }

  // 2. Move GPR-resident args 0..7 into x0..x7 via parallel-copy resolver
  let regArgs: i32 = argc if argc < 8 else 8;
  if (regArgs > 0) {
    ensurePcCap(ctx, regArgs);
    let pcN: i32 = 0;
    for (let i: i32 = 0; i < regArgs; i++) {
      let av: i32 = f.callArgsPtr[argStart + i];
      let sLoc: i32 = valLoc(ctx, av);
      if (isGprLoc(sLoc)) {
        ctx.pcDst[pcN] = i;
        ctx.pcSrc[pcN] = sLoc;
        pcN += 1;
      }
    }
    if (pcN > 0) emitParallelCopies(ctx, pcN);

    // 3. Move FP-resident (fmov x_i, d_src) and spilled args into x0..x7
    for (let i: i32 = 0; i < regArgs; i++) {
      let av: i32 = f.callArgsPtr[argStart + i];
      let sLoc: i32 = valLoc(ctx, av);
      if (!isGprLoc(sLoc) && sLoc >= 0) {
        emitLocMove(ctx, i, sLoc);
      }
    }
  }

  // 4. Emit Linux AArch64 host builtin syscalls or direct `bl` call
  if (fnIdx == BUILTIN_HOST_PRINT) {
    emitMovRR(b, GPR_X2, GPR_X1);           // len
    emitMovRR(b, GPR_X1, GPR_X0);           // ptr
    emitMovImm64(b, GPR_X0, 1i64);      // stdout
    emitMovImm64(b, GPR_X8, 64i64);     // SYS_write
    aU32(b, 0xD4000001);                    // svc #0
    if (stackBytes > 0) emitAddSpImm(b, stackBytes);
    return;
  }
  if (fnIdx == BUILTIN_HOST_EPRINT) {
    emitMovRR(b, GPR_X2, GPR_X1);           // len
    emitMovRR(b, GPR_X1, GPR_X0);           // ptr
    emitMovImm64(b, GPR_X0, 2i64);      // stderr
    emitMovImm64(b, GPR_X8, 64i64);     // SYS_write
    aU32(b, 0xD4000001);                    // svc #0
    if (stackBytes > 0) emitAddSpImm(b, stackBytes);
    return;
  }
  if (fnIdx == BUILTIN_HOST_EXIT) {
    emitMovImm64(b, GPR_X8, 93i64);     // SYS_exit
    aU32(b, 0xD4000001);                    // svc #0
    if (stackBytes > 0) emitAddSpImm(b, stackBytes);
    return;
  }
  if (fnIdx == BUILTIN_HOST_TIME_NS) {
    emitSubSpImm(b, 16);
    emitMovImm64(b, GPR_X0, 1i64);      // CLOCK_MONOTONIC
    aU32(b, 0x910003E1);                    // mov x1, sp
    emitMovImm64(b, GPR_X8, 113i64);    // SYS_clock_gettime
    aU32(b, 0xD4000001);                    // svc #0
    aU32(b, 0xA94007E0);                    // ldp x0, x1, [sp]
    emitAddSpImm(b, 16);
    emitMovImm64(b, GPR_X16, 1000000000i64);
    aU32(b, 0x9B100400);                    // madd x0, x0, x16, x1
  } else {
    let callPatch: i32 = aLen(b);
    aU32(b, 0x94000000); // bl 0
    st.callFixups = addAFixup(st.callFixups, callPatch, fnIdx);
    if (stackBytes > 0) emitAddSpImm(b, stackBytes);
  }

  // 5. Move return value from x0 into dstVal (fmov d_dst, x0 if FP)
  if (inst.dstVal >= 0 && inst.ty != TY_VOID) {
    let dLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dLoc >= 0 && dLoc != GPR_X0) {
      emitLocMove(ctx, dLoc, GPR_X0);
    }
  }
}

@unsafe
function emitEntryParams(ctx: EmitCtx, firstInstId: i32): i32 {
  let f: SsaFunc = ctx.f;
  let cur: i32 = firstInstId;
  let paramCount: i32 = 0;

  while (cur >= 0) {
    let inst: SsaInst = ssaInstPtr(f, cur) as SsaInst;
    if (inst.op != OP_PARAM) break;
    paramCount += 1;
    cur = inst.nextInst;
  }
  if (paramCount <= 0) return cur;

  ensurePcCap(ctx, paramCount);
  let pcN: i32 = 0;

  // Step 1: Move x0..x7 params whose destination is FP (fmov d_dst, x_i) or spill
  let pCur: i32 = firstInstId;
  while (pCur != cur) {
    let inst: SsaInst = ssaInstPtr(f, pCur) as SsaInst;
    if ((inst.flags & IF_DEAD) == 0) {
      let pi: i32 = inst.aux;
      let dLoc: i32 = valLoc(ctx, inst.dstVal);
      if (dLoc >= 0 && pi >= 0 && pi < 8) {
        if (isGprLoc(dLoc)) {
          ctx.pcDst[pcN] = dLoc;
          ctx.pcSrc[pcN] = pi;
          pcN += 1;
        } else {
          emitLocMove(ctx, dLoc, pi);
        }
      }
    }
    pCur = inst.nextInst;
  }

  // Step 2: Parallel-copy x0..x7 params whose destination is GPR
  if (pcN > 0) emitParallelCopies(ctx, pcN);

  // Step 3: Load stack params (pi >= 8) from [x29, #16 + (pi - 8)*8] or [sp, #(pi - 8)*8]
  let baseReg: i32 = GPR_X29 if ctx.hasFrame != 0 else GPR_SP;
  let baseOff: i32 = 16 if ctx.hasFrame != 0 else 0;
  pCur = firstInstId;
  while (pCur != cur) {
    let inst: SsaInst = ssaInstPtr(f, pCur) as SsaInst;
    if ((inst.flags & IF_DEAD) == 0) {
      let pi: i32 = inst.aux;
      let dLoc: i32 = valLoc(ctx, inst.dstVal);
      if (dLoc >= 0 && pi >= 8) {
        let inOff: i32 = baseOff + (pi - 8) * 8;
        if (isGprLoc(dLoc)) {
          emitLoadBase64(ctx.b, dLoc, baseReg, inOff);
        } else if (isFpLoc(dLoc)) {
          emitLoadBaseF64(ctx.b, dLoc - LOC_FP_BASE, baseReg, inOff);
        } else if (isSpillLoc(dLoc)) {
          emitLoadBase64(ctx.b, GPR_X17, baseReg, inOff);
          emitStoreBase64(ctx.b, GPR_X17, GPR_X29, locSpillOff(ctx, dLoc));
        }
      }
    }
    pCur = inst.nextInst;
  }

  return cur;
}

@unsafe
function emitSsaInst(ctx: EmitCtx, inst: SsaInst): void {
  if ((inst.flags & IF_DEAD) != 0) return;
  let op: i32 = inst.op;
  let b: Buf = ctx.b;

  if (op == OP_NOP || op == OP_BLK_PARAM || op == OP_PARAM) return;

  if (op == OP_CONST_I64 || op == OP_CONST_F64) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc >= 0) emitConstInst(ctx, dstLoc, inst.imm64);
    return;
  }

  if (op == OP_STR_ADDR) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let regDst: i32 = dstLoc if isGprLoc(dstLoc) else GPR_X17;
    let fixOff: i32 = aLen(b);
    aU32(b, 0x10000000 | regDst); // adr regDst, 0
    ctx.st.strFixups = addAStrFixup(ctx.st.strFixups, fixOff, inst.imm64 as usize, inst.aux);
    if (!isGprLoc(dstLoc)) emitLocMove(ctx, dstLoc, GPR_X17);
    return;
  }

  if (op == OP_COPY) {
    emitLocMove(ctx, valLoc(ctx, inst.dstVal), valLoc(ctx, inst.arg0));
    return;
  }

  if (op == OP_ADD || op == OP_SUB || op == OP_MUL || op == OP_SDIV || op == OP_AND || op == OP_OR || op == OP_XOR) {
    emitBinaryAlu(ctx, inst);
    return;
  }

  if (op == OP_SREM) {
    emitSremInst(ctx, inst);
    return;
  }

  if (op == OP_SHL || op == OP_ASHR) {
    emitShiftInst(ctx, inst);
    return;
  }

  if (op == OP_NEG || op == OP_NOT) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let rn: i32 = ensureValInGpr(ctx, inst.arg0, GPR_X16);
    let rd: i32 = dstLoc if isGprLoc(dstLoc) else GPR_X17;
    if (op == OP_NEG) aU32(b, 0xCB0003E0 | (rn << 16) | rd); // neg rd, rn
    else aU32(b, 0xAA2003E0 | (rn << 16) | rd);              // mvn rd, rn
    if (!isGprLoc(dstLoc)) emitLocMove(ctx, dstLoc, GPR_X17);
    return;
  }

  if (op == OP_LNOT) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let rn: i32 = ensureValInGpr(ctx, inst.arg0, GPR_X16);
    let is64: bool = is64BitType(ctx.f.valTypePtr[inst.arg0]);
    emitCmpImm12(b, is64, rn, 0);
    let rd: i32 = dstLoc if isGprLoc(dstLoc) else GPR_X17;
    emitCset(b, rd, COND_EQ);
    if (!isGprLoc(dstLoc)) emitLocMove(ctx, dstLoc, GPR_X17);
    return;
  }

  if (op == OP_FADD) { emitFpBinInst(ctx, inst, 0x1E602800); return; }
  if (op == OP_FSUB) { emitFpBinInst(ctx, inst, 0x1E603800); return; }
  if (op == OP_FMUL) { emitFpBinInst(ctx, inst, 0x1E600800); return; }
  if (op == OP_FDIV) { emitFpBinInst(ctx, inst, 0x1E601800); return; }
  if (op == OP_FMA)  { emitFmaInst(ctx, inst); return; }

  if (op == OP_FNEG) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let dn: i32 = ensureValInFp(ctx, inst.arg0, FP_D16);
    let dd: i32 = (dstLoc - LOC_FP_BASE) if isFpLoc(dstLoc) else FP_D17;
    aU32(b, 0x1E614000 | (dn << 5) | dd); // fneg dd, dn
    if (!isFpLoc(dstLoc)) emitLocMove(ctx, dstLoc, LOC_FP_BASE + FP_D17);
    return;
  }

  // AArch64 NEON 128-bit SIMD vector operations (.4s for f32x4, .2d for f64x2)
  if (op == OP_VEC_LOAD) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let rn: i32 = ensureValInGpr(ctx, inst.arg0, GPR_X16);
    let vd: i32 = (dstLoc - LOC_FP_BASE) if isFpLoc(dstLoc) else FP_D17;
    aU32(b, 0x3DC00000 | (rn << 5) | vd); // ldr qd, [xn]
    if (!isFpLoc(dstLoc)) emitLocMove(ctx, dstLoc, LOC_FP_BASE + FP_D17);
    return;
  }
  if (op == OP_VEC_STORE) {
    let rn: i32 = ensureValInGpr(ctx, inst.arg0, GPR_X16);
    let vs: i32 = ensureValInFp(ctx, inst.arg1, FP_D17);
    aU32(b, 0x3D800000 | (rn << 5) | vs); // str qs, [xn]
    return;
  }
  if (op == OP_VEC_ADD || op == OP_VEC_SUB || op == OP_VEC_MUL || op == OP_VEC_MIN || op == OP_VEC_MAX) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let isF32: bool = inst.ty == TY_F32;
    let vn: i32 = ensureValInFp(ctx, inst.arg0, FP_D16);
    let vm: i32 = ensureValInFp(ctx, inst.arg1, FP_D17);
    let vd: i32 = (dstLoc - LOC_FP_BASE) if isFpLoc(dstLoc) else FP_D17;
    let enc: i32 = 0x4E20D400 if isF32 else 0x4E60D400; // fadd
    if (op == OP_VEC_SUB) enc = 0x4EA0D400 if isF32 else 0x4EE0D400;
    else if (op == OP_VEC_MUL) enc = 0x6E20DC00 if isF32 else 0x6E60DC00;
    else if (op == OP_VEC_MIN) enc = 0x4EA0F400 if isF32 else 0x4EE0F400;
    else if (op == OP_VEC_MAX) enc = 0x4E20F400 if isF32 else 0x4E60F400;
    aU32(b, enc | (vm << 16) | (vn << 5) | vd);
    if (!isFpLoc(dstLoc)) emitLocMove(ctx, dstLoc, LOC_FP_BASE + FP_D17);
    return;
  }
  if (op == OP_VEC_FMA) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let isF32: bool = inst.ty == TY_F32;
    let l2: i32 = valLoc(ctx, inst.arg2);
    let vd: i32 = (dstLoc - LOC_FP_BASE) if isFpLoc(dstLoc) else FP_D17;
    if (isFpLoc(l2)) {
      let va: i32 = l2 - LOC_FP_BASE;
      if (va != vd) aU32(b, 0x4EA01C00 | (va << 16) | (va << 5) | vd); // mov vd.16b, va.16b
    } else {
      emitLocMove(ctx, LOC_FP_BASE + vd, l2);
    }
    let vn: i32 = ensureValInFp(ctx, inst.arg0, FP_D16);
    let vm: i32 = ensureValInFp(ctx, inst.arg1, FP_D17);
    let fmlaOp: i32 = 0x4E20CC00 if isF32 else 0x4E60CC00; // fmla.4s / fmla.2d
    aU32(b, fmlaOp | (vm << 16) | (vn << 5) | vd);
    if (!isFpLoc(dstLoc)) emitLocMove(ctx, dstLoc, LOC_FP_BASE + FP_D17);
    return;
  }
  if (op == OP_VEC_SPLAT) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let isF32: bool = inst.ty == TY_F32;
    let vn: i32 = ensureValInFp(ctx, inst.arg0, FP_D16);
    let vd: i32 = (dstLoc - LOC_FP_BASE) if isFpLoc(dstLoc) else FP_D17;
    let dupOp: i32 = 0x4E040400 if isF32 else 0x4E080400; // dup.4s / dup.2d
    aU32(b, dupOp | (vn << 5) | vd);
    if (!isFpLoc(dstLoc)) emitLocMove(ctx, dstLoc, LOC_FP_BASE + FP_D17);
    return;
  }
  if (op == OP_VEC_HADD) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let isF32: bool = inst.ty == TY_F32;
    let vn: i32 = ensureValInFp(ctx, inst.arg0, FP_D16);
    let vd: i32 = (dstLoc - LOC_FP_BASE) if isFpLoc(dstLoc) else FP_D17;
    if (isF32) {
      aU32(b, 0x6E20D400 | (vn << 16) | (vn << 5) | vd); // faddp vd.4s, vn.4s, vn.4s
      aU32(b, 0x6E20D400 | (vd << 16) | (vd << 5) | vd); // faddp vd.4s, vd.4s, vd.4s
    } else {
      aU32(b, 0x7E70D800 | (vn << 5) | vd); // faddp dd, vn.2d
    }
    if (!isFpLoc(dstLoc)) emitLocMove(ctx, dstLoc, LOC_FP_BASE + FP_D17);
    return;
  }
  if (op == OP_VEC_SHUFFLE) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let vn: i32 = ensureValInFp(ctx, inst.arg0, FP_D16);
    let vm: i32 = ensureValInFp(ctx, inst.arg1, FP_D17);
    let vd: i32 = (dstLoc - LOC_FP_BASE) if isFpLoc(dstLoc) else FP_D17;
    let imm4: i32 = inst.aux & 15;
    aU32(b, 0x6E000000 | (vm << 16) | (imm4 << 11) | (vn << 5) | vd); // ext vd.16b, vn.16b, vm.16b, #imm4
    if (!isFpLoc(dstLoc)) emitLocMove(ctx, dstLoc, LOC_FP_BASE + FP_D17);
    return;
  }

  if (op == OP_CMP) { emitCmpInst(ctx, inst); return; }
  if (op == OP_FCMP) { emitFcmpInst(ctx, inst); return; }
  if (op == OP_SELECT) { emitSelectInst(ctx, inst); return; }

  if (op == OP_ITOF) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let srcTy: i32 = inst.aux if inst.aux != 0 else ctx.f.valTypePtr[inst.arg0];
    let rn: i32 = ensureValInGpr(ctx, inst.arg0, GPR_X16);
    let dd: i32 = (dstLoc - LOC_FP_BASE) if isFpLoc(dstLoc) else FP_D17;
    if (srcTy == TY_I32 || srcTy == TY_I8 || srcTy == TY_I16 || srcTy == TY_BOOL) {
      aU32(b, 0x1E620000 | (rn << 5) | dd); // scvtf dd, wn
    } else if (srcTy == TY_U32 || srcTy == TY_U8 || srcTy == TY_U16) {
      aU32(b, 0x1E630000 | (rn << 5) | dd); // ucvtf dd, wn
    } else if (srcTy == TY_U64 || srcTy == TY_USIZE) {
      aU32(b, 0x9E630000 | (rn << 5) | dd); // ucvtf dd, xn
    } else {
      aU32(b, 0x9E620000 | (rn << 5) | dd); // scvtf dd, xn
    }
    if (!isFpLoc(dstLoc)) emitLocMove(ctx, dstLoc, LOC_FP_BASE + FP_D17);
    return;
  }

  if (op == OP_FTOI) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let dstTy: i32 = inst.ty if inst.ty != 0 else inst.aux;
    let dn: i32 = ensureValInFp(ctx, inst.arg0, FP_D16);
    let rd: i32 = dstLoc if isGprLoc(dstLoc) else GPR_X17;
    if (dstTy == TY_I32) {
      aU32(b, 0x1E780000 | (dn << 5) | rd); // fcvtzs wd, dn
      aU32(b, 0x93407C00 | (rd << 5) | rd); // sxtw xd, wd
    } else if (dstTy == TY_U32 || dstTy == TY_U8 || dstTy == TY_U16) {
      aU32(b, 0x1E790000 | (dn << 5) | rd); // fcvtzu wd, dn
    } else if (dstTy == TY_U64 || dstTy == TY_USIZE) {
      aU32(b, 0x9E790000 | (dn << 5) | rd); // fcvtzu xd, dn
    } else {
      aU32(b, 0x9E780000 | (dn << 5) | rd); // fcvtzs xd, dn
    }
    if (!isGprLoc(dstLoc)) emitLocMove(ctx, dstLoc, GPR_X17);
    return;
  }

  if (op == OP_SEXT) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let rn: i32 = ensureValInGpr(ctx, inst.arg0, GPR_X16);
    let rd: i32 = dstLoc if isGprLoc(dstLoc) else GPR_X17;
    if (inst.aux == TY_I8) aU32(b, 0x93401C00 | (rn << 5) | rd);      // sxtb xd, wn
    else if (inst.aux == TY_I16) aU32(b, 0x93403C00 | (rn << 5) | rd); // sxth xd, wn
    else aU32(b, 0x93407C00 | (rn << 5) | rd);                         // sxtw xd, wn
    if (!isGprLoc(dstLoc)) emitLocMove(ctx, dstLoc, GPR_X17);
    return;
  }

  if (op == OP_LOAD) { emitLoadInst(ctx, inst); return; }
  if (op == OP_STORE) { emitStoreInst(ctx, inst); return; }

  if (op == OP_LOAD_GLOBAL) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let pOff: i32 = aLen(b);
    aU32(b, 0x10000010); // adr x16, rel
    ctx.st.globalFixups = addAFixup(ctx.st.globalFixups, pOff, inst.aux);
    if (isFpLoc(dstLoc)) {
      aU32(b, 0xFD400200 | (dstLoc - LOC_FP_BASE)); // ldr d_dst, [x16]
    } else if (isGprLoc(dstLoc)) {
      aU32(b, 0xF9400200 | dstLoc); // ldr x_dst, [x16]
    } else {
      aU32(b, 0xF9400200 | GPR_X17); // ldr x17, [x16]
      emitLocMove(ctx, dstLoc, GPR_X17);
    }
    return;
  }

  if (op == OP_STORE_GLOBAL) {
    let srcLoc: i32 = valLoc(ctx, inst.arg0);
    if (srcLoc < 0) return;
    let pOff: i32 = aLen(b);
    aU32(b, 0x10000010); // adr x16, rel
    ctx.st.globalFixups = addAFixup(ctx.st.globalFixups, pOff, inst.aux);
    if (isFpLoc(srcLoc)) {
      aU32(b, 0xFD000200 | (srcLoc - LOC_FP_BASE)); // str d_src, [x16]
    } else if (isGprLoc(srcLoc)) {
      aU32(b, 0xF9000200 | srcLoc); // str x_src, [x16]
    } else {
      emitLocMove(ctx, GPR_X17, srcLoc);
      aU32(b, 0xF9000200 | GPR_X17); // str x17, [x16]
    }
    return;
  }

  if (op == OP_CALL) { emitCallInst(ctx, inst); return; }
}

// ---------- Terminator Emitter ----------

@unsafe
function emitTerminator(ctx: EmitCtx, blk: SsaBlock, nextBlkId: i32): void {
  let term: i32 = blk.termOp;
  let b: Buf = ctx.b;

  if (term == TERM_JMP) {
    emitEdgeCopies(ctx, blk.succ0, blk.jmpArg0Start, blk.jmpArg0Count);
    if (blk.succ0 != nextBlkId) {
      emitJmpBlk(ctx, blk.succ0);
    }
    return;
  }

  if (term == TERM_BR) {
    let hasThenCopies: bool = edgeHasNonTrivialCopy(ctx, blk.succ0, blk.jmpArg0Start, blk.jmpArg0Count);
    let hasElseCopies: bool = edgeHasNonTrivialCopy(ctx, blk.succ1, blk.jmpArg1Start, blk.jmpArg1Count);
    let condReg: i32 = ensureValInGpr(ctx, blk.condVal, GPR_X16);
    let is64Cond: bool = is64BitType(ctx.f.valTypePtr[blk.condVal]);

    if (!hasThenCopies && !hasElseCopies) {
      if (blk.succ0 == nextBlkId) {
        emitCbzBlk(ctx, condReg, is64Cond, false, blk.succ1); // cbz succ1, fallthrough succ0
      } else if (blk.succ1 == nextBlkId) {
        emitCbzBlk(ctx, condReg, is64Cond, true, blk.succ0);  // cbnz succ0, fallthrough succ1
      } else {
        emitCbzBlk(ctx, condReg, is64Cond, true, blk.succ0);
        emitJmpBlk(ctx, blk.succ1);
      }
      return;
    }

    if (!hasThenCopies) {
      emitCbzBlk(ctx, condReg, is64Cond, true, blk.succ0);
      emitEdgeCopies(ctx, blk.succ1, blk.jmpArg1Start, blk.jmpArg1Count);
      if (blk.succ1 != nextBlkId) emitJmpBlk(ctx, blk.succ1);
      return;
    }

    if (!hasElseCopies) {
      emitCbzBlk(ctx, condReg, is64Cond, false, blk.succ1);
      emitEdgeCopies(ctx, blk.succ0, blk.jmpArg0Start, blk.jmpArg0Count);
      if (blk.succ0 != nextBlkId) emitJmpBlk(ctx, blk.succ0);
      return;
    }

    let pElseStub: i32 = aLen(b);
    emitCbzWord(b, condReg, is64Cond, false);
    emitEdgeCopies(ctx, blk.succ0, blk.jmpArg0Start, blk.jmpArg0Count);
    emitJmpBlk(ctx, blk.succ0);
    aPatchCond19(b, pElseStub, aLen(b));
    emitEdgeCopies(ctx, blk.succ1, blk.jmpArg1Start, blk.jmpArg1Count);
    if (blk.succ1 != nextBlkId) emitJmpBlk(ctx, blk.succ1);
    return;
  }

  if (term == TERM_RET) {
    if (blk.retVal >= 0) {
      let rLoc: i32 = valLoc(ctx, blk.retVal);
      if (rLoc >= 0 && rLoc != GPR_X0) {
        emitLocMove(ctx, GPR_X0, rLoc);
      }
    }
    emitEpilogue(ctx);
    return;
  }

  if (term == TERM_UNREACHABLE) {
    aU32(b, 0xD4200000); // brk #0
    return;
  }

  emitEpilogue(ctx);
}

// ---------- Public Entry Point ----------

@unsafe
export function emitSsaFnAArch64(st: AState, ssaFnPtr: usize): bool {
  if (ssaFnPtr == 0) return false;
  let f: SsaFunc = ssaFnPtr as SsaFunc;
  if (!isSsaFnEligibleAArch64(f)) return false;

  let raPtr: usize = allocAArch64Regs(ssaFnPtr);
  let ra: A64RegAllocResult = raPtr as A64RegAllocResult;
  let b: Buf = st.buf;

  let isMinimalLeaf: bool =
    ra.hasCalls == 0 &&
    ra.spillSlotCount == 0 &&
    ra.usedCalleeGprMask == 0 &&
    ra.usedCalleeFpMask == 0;

  let savedGprs: ptr<i32> = alloc(12 * 4) as ptr<i32>;
  let savedGprCount: i32 = 0;
  for (let r: i32 = 19; r <= 28; r++) {
    if ((ra.usedCalleeGprMask & (1 << r)) != 0) {
      savedGprs[savedGprCount] = r;
      savedGprCount += 1;
    }
  }

  let savedFps: ptr<i32> = alloc(8 * 4) as ptr<i32>;
  let savedFpCount: i32 = 0;
  for (let r: i32 = 8; r <= 15; r++) {
    if ((ra.usedCalleeFpMask & (1 << r)) != 0) {
      savedFps[savedFpCount] = r;
      savedFpCount += 1;
    }
  }

  let gprBytes: i32 = savedGprCount * 8;
  let fpBytes: i32 = savedFpCount * 8;
  let spillBytes: i32 = ra.spillSlotCount * 8;
  let rawFrame: i32 = gprBytes + fpBytes + spillBytes;
  let frameBytes: i32 = 0 if isMinimalLeaf else ((rawFrame + 15) & ~15);

  let ctxPtr: usize = alloc(sizeof(EmitCtx));
  let ctx: EmitCtx = ctxPtr as EmitCtx;
  ctx.st = st;
  ctx.b = b;
  ctx.f = f;
  ctx.ra = ra;
  ctx.hasFrame = 0 if isMinimalLeaf else 1;
  ctx.savedGprCount = savedGprCount;
  ctx.savedGprs = savedGprs;
  ctx.savedFpCount = savedFpCount;
  ctx.savedFps = savedFps;
  ctx.frameBytes = frameBytes;
  ctx.fpSaveBaseOff = gprBytes;
  ctx.spillBaseOff = gprBytes + fpBytes;

  let nBlks: i32 = f.blockCount if f.blockCount > 0 else 1;
  ctx.blkOffsets = alloc(nBlks * 4) as ptr<i32>;
  for (let i: i32 = 0; i < nBlks; i++) ctx.blkOffsets[i] = 0;
  ctx.jmpPatchCap = 128;
  ctx.jmpPatchCount = 0;
  ctx.jmpPatches = alloc(ctx.jmpPatchCap * 4) as ptr<i32>;
  ctx.jmpTargets = alloc(ctx.jmpPatchCap * 4) as ptr<i32>;
  ctx.jmpIsCond = alloc(ctx.jmpPatchCap * 4) as ptr<i32>;
  ctx.pcCap = 32;
  ctx.pcDst = alloc(ctx.pcCap * 4) as ptr<i32>;
  ctx.pcSrc = alloc(ctx.pcCap * 4) as ptr<i32>;

  emitPrologue(ctx);

  let orderCount: i32 = f.rpoCount if f.rpoCount > 0 else f.blockCount;
  if (orderCount <= 0) {
    emitEpilogue(ctx);
    return true;
  }

  for (let ri: i32 = 0; ri < orderCount; ri++) {
    let bId: i32 = f.rpoPtr[ri] if f.rpoCount > 0 else ri;
    let nextBlkId: i32 = (f.rpoPtr[ri + 1] if f.rpoCount > 0 else (ri + 1)) if (ri + 1 < orderCount) else -1;
    ctx.blkOffsets[bId] = aLen(b);

    let blk: SsaBlock = ssaBlockPtr(f, bId) as SsaBlock;
    let curInst: i32 = blk.firstInst;
    if (ri == 0 && curInst >= 0) {
      let first: SsaInst = ssaInstPtr(f, curInst) as SsaInst;
      if (first.op == OP_PARAM) {
        curInst = emitEntryParams(ctx, curInst);
      }
    }

    while (curInst >= 0) {
      let inst: SsaInst = ssaInstPtr(f, curInst) as SsaInst;
      emitSsaInst(ctx, inst);
      curInst = inst.nextInst;
    }

    emitTerminator(ctx, blk, nextBlkId);
  }

  for (let pi: i32 = 0; pi < ctx.jmpPatchCount; pi++) {
    let pOff: i32 = ctx.jmpPatches[pi];
    let targetBlk: i32 = ctx.jmpTargets[pi];
    let targetOff: i32 = ctx.blkOffsets[targetBlk] if (targetBlk >= 0 && targetBlk < f.blockCount) else 0;
    if (ctx.jmpIsCond[pi] != 0) aPatchCond19(b, pOff, targetOff);
    else aPatchB26(b, pOff, targetOff);
  }

  return true;
}

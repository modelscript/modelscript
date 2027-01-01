// SPDX-License-Identifier: AGPL-3.0-or-later
// Elementwise Producer-Consumer Loop Fusion Pass on Canonical SoA MIR.
// Detects adjacent single-block counted loops `for (i = 0; i < N; i += 1)` with
// identical trip counts and unit stride where:
//   1. Producer loop writes solely to a locally allocated non-escaping buffer `tmp`
//      (`tmp[i] = expr1(i)`), with no side effects, traps, calls, or loop-carried deps.
//   2. Consumer loop reads `tmp[i]` elementwise at the exact same index `i` and does
//      not alias-write any location read by `expr1(i)`.
//   3. `tmp` does not escape and has no uses outside the producer store and consumer loads.
// Inlines `expr1(i)` at the start of the consumer loop body (replacing `tmp[i]` loads),
// removes the producer loop, and removes the dead `tmp` allocation, leaving a single
// fused loop ready for `mir-vectorize`. Zero generics, zero closures; Stage-0 clean.
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { MirFunc, MirModule } from "../../ir/mir";
import { MirBuilder } from "../../ir/mir-builder";
import { mirAnalyzeFunc, mirDominates } from "../../ir/mir-cfg";
import { BUILTIN_MIR_SP_RESTORE } from "../../ir/types";
import {
  CAST_BITCAST,
  CAST_INTTOPTR,
  CAST_PTRTOINT,
  CAST_SEXT,
  CAST_ZEXT,
  CC_KERNEL,
  instIsVolatile,
  instOvfMode,
  MIR_CC_SLT,
  MIR_CC_ULT,
  MIR_OP_ADD,
  MIR_OP_AND,
  MIR_OP_ASHR,
  MIR_OP_BITNOT,
  MIR_OP_BUILTIN,
  MIR_OP_CALL,
  MIR_OP_CAST,
  MIR_OP_CONST_BOOL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_CONST_NULL,
  MIR_OP_COPY,
  MIR_OP_FADD,
  MIR_OP_FCMP,
  MIR_OP_FDIV,
  MIR_OP_FIELD_ADDR,
  MIR_OP_FMA,
  MIR_OP_FMUL,
  MIR_OP_FNEG,
  MIR_OP_FREM,
  MIR_OP_FSUB,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LNOT,
  MIR_OP_LOAD,
  MIR_OP_LSHR,
  MIR_OP_MUL,
  MIR_OP_ND_LOAD,
  MIR_OP_ND_STORE,
  MIR_OP_NEG,
  MIR_OP_NOP,
  MIR_OP_OR,
  MIR_OP_SELECT,
  MIR_OP_SELECT_CT,
  MIR_OP_SHL,
  MIR_OP_STACK_SLOT,
  MIR_OP_STORE,
  MIR_OP_SUB,
  MIR_OP_XOR,
  mirOpIsIntDivRem,
  OVF_TRAP,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
  TERM_SWITCH,
  TERM_UNREACHABLE,
  TERM_YIELD,
  TY_MIR_BOOL,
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
  VF_LINEAR,
} from "../../ir/mir-types";
import { areDistinctMirBases } from "./mir-dependence";
import { mirInitValMap, mirIsPureHoistable, mirReplaceAllUses, mirUnlinkInst } from "./mir-opt-util";

const MAX_FUSION_ITERS: i32 = 8;
const MAX_TRACE_DEPTH: i32 = 12;
const MAX_LOOP_LOADS: i32 = 64;
const MAX_LOOP_STORES: i32 = 32;
const MAX_MID_BLOCKS: i32 = 8;

const TMP_NONE: i32 = 0;
const TMP_STACK_SLOT: i32 = 1;
const TMP_ALLOC_CALL: i32 = 2;

class FusionLoop {
  hdr: i32;
  pre: i32;
  body: i32;
  latch: i32;
  exitBlk: i32;
  regId: i32;
  depth: i32;
  ivParam: i32;
  ivParamIdx: i32;
  ivInit: i32;
  bound: i32;
  cc: i32;
  ivIncInst: i32;
  paramCount: i32;

  constructor() {
    this.hdr = -1;
    this.pre = -1;
    this.body = -1;
    this.latch = -1;
    this.exitBlk = -1;
    this.regId = -1;
    this.depth = 0;
    this.ivParam = -1;
    this.ivParamIdx = -1;
    this.ivInit = -1;
    this.bound = -1;
    this.cc = -1;
    this.ivIncInst = -1;
    this.paramCount = 0;
  }

  reset(): void {
    this.hdr = -1;
    this.pre = -1;
    this.body = -1;
    this.latch = -1;
    this.exitBlk = -1;
    this.regId = -1;
    this.depth = 0;
    this.ivParam = -1;
    this.ivParamIdx = -1;
    this.ivInit = -1;
    this.bound = -1;
    this.cc = -1;
    this.ivIncInst = -1;
    this.paramCount = 0;
  }
}

function elemSizeForScalarTy(ty: i32): i32 {
  if (ty == TY_MIR_BOOL || ty == TY_MIR_I8 || ty == TY_MIR_U8) return 1;
  if (ty == TY_MIR_I16 || ty == TY_MIR_U16) return 2;
  if (ty == TY_MIR_F32 || ty == TY_MIR_I32 || ty == TY_MIR_U32) return 4;
  if (ty == TY_MIR_F64 || ty == TY_MIR_I64 || ty == TY_MIR_U64) return 8;
  return 0;
}

function getConstI64(fn: MirFunc, val: i32, outVal: i64*): bool {
  if (val < 0 || val >= fn.valCount) return false;
  unsafe {
    let di = fn.valDefInst[val];
    if (di < 0 || (fn.instOp[di] as i32) != MIR_OP_CONST_INT) return false;
    outVal[0] = fn.instImm64[di];
  }
  return true;
}

function sameConstOrVal(fn: MirFunc, a: i32, b: i32): bool {
  if (a < 0 || b < 0 || a >= fn.valCount || b >= fn.valCount) return false;
  if (a == b) return true;
  unsafe {
    let da = fn.valDefInst[a];
    let db = fn.valDefInst[b];
    if (da >= 0 && db >= 0) {
      if ((fn.instOp[da] as i32) == MIR_OP_CONST_INT && (fn.instOp[db] as i32) == MIR_OP_CONST_INT) {
        return fn.instImm64[da] == fn.instImm64[db];
      }
    }
  }
  return false;
}

function isConstZeroI64(fn: MirFunc, val: i32): bool {
  if (val < 0 || val >= fn.valCount) return false;
  unsafe {
    let di = fn.valDefInst[val];
    if (di < 0 || (fn.instOp[di] as i32) != MIR_OP_CONST_INT) return false;
    return fn.instImm64[di] == (0 as i64);
  }
}

function isConstOneI64(fn: MirFunc, val: i32): bool {
  if (val < 0 || val >= fn.valCount) return false;
  unsafe {
    let di = fn.valDefInst[val];
    if (di < 0 || (fn.instOp[di] as i32) != MIR_OP_CONST_INT) return false;
    return fn.instImm64[di] == (1 as i64);
  }
}

function isPtrWrapperCast(ck: i32): bool {
  return ck == CAST_BITCAST || ck == CAST_INTTOPTR || ck == CAST_PTRTOINT;
}

function stripCopyAndPtrCast(fn: MirFunc, val: i32): i32 {
  let cur = val;
  let steps = 0;
  while (steps < MAX_TRACE_DEPTH && cur >= 0 && cur < fn.valCount) {
    unsafe {
      let di = fn.valDefInst[cur];
      if (di < 0) break;
      let op = fn.instOp[di] as i32;
      if (op == MIR_OP_COPY && (fn.instArgCount[di] as i32) == 1) {
        let nxt = fn.argPool[fn.instArgStart[di]];
        if (nxt == cur) break;
        cur = nxt;
      } else if (op == MIR_OP_CAST && (fn.instArgCount[di] as i32) == 1 && isPtrWrapperCast(fn.instExtra[di])) {
        let nxt = fn.argPool[fn.instArgStart[di]];
        if (nxt == cur) break;
        cur = nxt;
      } else {
        break;
      }
    }
    steps += 1;
  }
  return cur;
}

function stripIdxCast(fn: MirFunc, val: i32): i32 {
  let cur = val;
  let steps = 0;
  while (steps < MAX_TRACE_DEPTH && cur >= 0 && cur < fn.valCount) {
    unsafe {
      let di = fn.valDefInst[cur];
      if (di < 0) break;
      let op = fn.instOp[di] as i32;
      if (op == MIR_OP_COPY && (fn.instArgCount[di] as i32) == 1) {
        let nxt = fn.argPool[fn.instArgStart[di]];
        if (nxt == cur) break;
        cur = nxt;
      } else if (
        op == MIR_OP_CAST && (fn.instArgCount[di] as i32) == 1 &&
        (fn.instExtra[di] == CAST_SEXT || fn.instExtra[di] == CAST_ZEXT)
      ) {
        let nxt = fn.argPool[fn.instArgStart[di]];
        if (nxt == cur) break;
        cur = nxt;
      } else {
        break;
      }
    }
    steps += 1;
  }
  return cur;
}

function isKnownAllocCallee(mod: MirModule, fn: MirFunc, calleeIdx: i32): bool {
  if (calleeIdx < 0 || calleeIdx >= mod.fnCount) return false;
  let cf = mod.getFunc(calleeIdx);
  if (cf == fn) return false;
  if (cf.paramCount != 1) return false;
  if (cf.nameLen == 5 && bytesSliceEqual(cf.namePtr, 5, "alloc" as usize, 5)) return true;
  if (cf.nameLen == 12 && bytesSliceEqual(cf.namePtr, 12, "scratchAlloc" as usize, 12)) return true;
  return false;
}

function classifyLocalAllocRoot(mod: MirModule, fn: MirFunc, rootVal: i32): i32 {
  if (rootVal < 0 || rootVal >= fn.valCount) return TMP_NONE;
  unsafe {
    let di = fn.valDefInst[rootVal];
    if (di < 0) return TMP_NONE;
    if (instIsVolatile(fn.instFlags[di] as i32)) return TMP_NONE;
    let op = fn.instOp[di] as i32;
    if (op == MIR_OP_STACK_SLOT) return TMP_STACK_SLOT;
    if (op == MIR_OP_CALL && isKnownAllocCallee(mod, fn, fn.instExtra[di])) return TMP_ALLOC_CALL;
  }
  return TMP_NONE;
}

function isBlkInLoop(blk: i32, lp: FusionLoop): bool {
  return blk >= 0 && (blk == lp.hdr || blk == lp.body || blk == lp.latch);
}

function isSafePureProducerInst(fn: MirFunc, ii: i32): bool {
  unsafe {
    let op = fn.instOp[ii] as i32;
    let flags = fn.instFlags[ii] as i32;
    if (instIsVolatile(flags)) return false;
    if (mirOpIsIntDivRem(op)) return false;
    if (
      (op == MIR_OP_ADD || op == MIR_OP_SUB || op == MIR_OP_MUL || op == MIR_OP_NEG) &&
      instOvfMode(flags) == OVF_TRAP
    ) {
      return false;
    }
    switch (op) {
      case MIR_OP_NOP:
      case MIR_OP_CONST_INT:
      case MIR_OP_CONST_FLOAT:
      case MIR_OP_CONST_BOOL:
      case MIR_OP_CONST_NULL:
      case MIR_OP_COPY:
      case MIR_OP_SELECT:
      case MIR_OP_SELECT_CT:
      case MIR_OP_ADD:
      case MIR_OP_SUB:
      case MIR_OP_MUL:
      case MIR_OP_AND:
      case MIR_OP_OR:
      case MIR_OP_XOR:
      case MIR_OP_SHL:
      case MIR_OP_ASHR:
      case MIR_OP_LSHR:
      case MIR_OP_NEG:
      case MIR_OP_BITNOT:
      case MIR_OP_LNOT:
      case MIR_OP_FADD:
      case MIR_OP_FSUB:
      case MIR_OP_FMUL:
      case MIR_OP_FDIV:
      case MIR_OP_FREM:
      case MIR_OP_FMA:
      case MIR_OP_FNEG:
      case MIR_OP_ICMP:
      case MIR_OP_FCMP:
      case MIR_OP_CAST:
      case MIR_OP_INDEX_ADDR:
      case MIR_OP_FIELD_ADDR: {
        return true;
      }
      default: {
        return false;
      }
    }
  }
}

function isSafeConsumerNonMemInst(fn: MirFunc, ii: i32): bool {
  return isSafePureProducerInst(fn, ii);
}

// Extracts an exact unit-stride offset `base + 1 * iv + constOff` (with elemSz).
// Returns true if matched and writes base/off/elemSz; handles INDEX_ADDR and ADD(base, iv*elemSz).
function extractAffineElemPtr(
  fn: MirFunc,
  ptrVal: i32,
  ivVal: i32,
  defaultElemSz: i32,
  outBase: i32*,
  outOff: i32*,
  outElemSz: i32*,
  outIsExactIv: u8*
): bool {
  if (ptrVal < 0 || ptrVal >= fn.valCount || defaultElemSz <= 0) return false;
  unsafe {
    let di = fn.valDefInst[ptrVal];
    if (di < 0) return false;
    let op = fn.instOp[di] as i32;
    let ac = fn.instArgCount[di] as i32;
    let as0 = fn.instArgStart[di];
    if (op == MIR_OP_INDEX_ADDR && ac == 2) {
      let base = fn.argPool[as0];
      let rawIdx = fn.argPool[as0 + 1];
      let esz = fn.instExtra[di];
      if (esz <= 0) esz = defaultElemSz;
      let idx = stripIdxCast(fn, rawIdx);
      if (idx == ivVal) {
        outBase[0] = base;
        outOff[0] = 0;
        outElemSz[0] = esz;
        outIsExactIv[0] = 1u8;
        return true;
      }
      // Handle `iv + constOff` or `iv - constOff` (non-exact index; allowed for non-tmp alias checks).
      let idi = fn.valDefInst[idx] if (idx >= 0 && idx < fn.valCount) else -1;
      if (idi >= 0) {
        let iop = fn.instOp[idi] as i32;
        if ((iop == MIR_OP_ADD || iop == MIR_OP_SUB) && (fn.instArgCount[idi] as i32) == 2) {
          let x0 = stripIdxCast(fn, fn.argPool[fn.instArgStart[idi]]);
          let x1 = stripIdxCast(fn, fn.argPool[fn.instArgStart[idi] + 1]);
          let scTmp = scratchMark();
          let cBuf = scratchAlloc(8) as i64*;
          if (x0 == ivVal && getConstI64(fn, x1, cBuf)) {
            let offVal = cBuf[0] as i32;
            scratchReset(scTmp);
            outBase[0] = base;
            outOff[0] = offVal if iop == MIR_OP_ADD else -offVal;
            outElemSz[0] = esz;
            outIsExactIv[0] = (1 if offVal == 0 else 0) as u8;
            return true;
          }
          if (iop == MIR_OP_ADD && x1 == ivVal && getConstI64(fn, x0, cBuf)) {
            let offVal = cBuf[0] as i32;
            scratchReset(scTmp);
            outBase[0] = base;
            outOff[0] = offVal;
            outElemSz[0] = esz;
            outIsExactIv[0] = (1 if offVal == 0 else 0) as u8;
            return true;
          }
          scratchReset(scTmp);
        }
      }
      return false;
    }
    if (op == MIR_OP_ADD && ac == 2) {
      let a0 = fn.argPool[as0];
      let a1 = fn.argPool[as0 + 1];
      let base = -1;
      let offByte = -1;
      if (isScaledIvByteOffset(fn, a1, ivVal, defaultElemSz)) {
        base = a0;
        offByte = a1;
      } else if (isScaledIvByteOffset(fn, a0, ivVal, defaultElemSz)) {
        base = a1;
        offByte = a0;
      }
      if (base >= 0 && offByte >= 0) {
        outBase[0] = base;
        outOff[0] = 0;
        outElemSz[0] = defaultElemSz;
        outIsExactIv[0] = 1u8;
        return true;
      }
    }
  }
  return false;
}

function isScaledIvByteOffset(fn: MirFunc, val: i32, ivVal: i32, elemSz: i32): bool {
  if (val < 0 || val >= fn.valCount || elemSz <= 0) return false;
  unsafe {
    if (elemSz == 1 && stripIdxCast(fn, val) == ivVal) return true;
    let di = fn.valDefInst[val];
    if (di < 0) return false;
    let op = fn.instOp[di] as i32;
    if ((fn.instArgCount[di] as i32) != 2) return false;
    let a0 = fn.argPool[fn.instArgStart[di]];
    let a1 = fn.argPool[fn.instArgStart[di] + 1];
    let scTmp = scratchMark();
    let cBuf = scratchAlloc(8) as i64*;
    if (op == MIR_OP_MUL) {
      if (stripIdxCast(fn, a0) == ivVal && getConstI64(fn, a1, cBuf) && cBuf[0] == (elemSz as i64)) {
        scratchReset(scTmp);
        return true;
      }
      if (stripIdxCast(fn, a1) == ivVal && getConstI64(fn, a0, cBuf) && cBuf[0] == (elemSz as i64)) {
        scratchReset(scTmp);
        return true;
      }
    } else if (op == MIR_OP_SHL) {
      if (
        stripIdxCast(fn, a0) == ivVal && getConstI64(fn, a1, cBuf) &&
        cBuf[0] >= (0 as i64) && cBuf[0] < (8 as i64) && (1 << (cBuf[0] as i32)) == elemSz
      ) {
        scratchReset(scTmp);
        return true;
      }
    }
    scratchReset(scTmp);
  }
  return false;
}

// Verifies whether a local allocation (`STACK_SLOT` or `alloc`/`scratchAlloc` call)
// never escapes its base pointer anywhere in the function.
function isLocalAllocNonEscaping(mod: MirModule, fn: MirFunc, rootVal: i32): bool {
  let kind = classifyLocalAllocRoot(mod, fn, rootVal);
  if (kind == TMP_NONE) return false;
  if (kind == TMP_STACK_SLOT) return true; // STACK_SLOTs handled separately via areDistinctMirBases too, still check escape!

  let vc = fn.valCount;
  let scTmp = scratchMark();
  unsafe {
    let isDerived = scratchAlloc((vc + 1) as usize) as u8*;
    let isAddr = scratchAlloc((vc + 1) as usize) as u8*;
    let wl = scratchAlloc(((vc + 1) as usize) * 4) as i32*;
    for (let v = 0; v <= vc; v += 1) {
      isDerived[v] = 0u8;
      isAddr[v] = 0u8;
    }
    isDerived[rootVal] = 1u8;
    wl[0] = rootVal;
    let wlTop = 1;

    while (wlTop > 0) {
      wlTop -= 1;
      let cur = wl[wlTop];
      for (let bi = 0; bi < fn.blkCount; bi += 1) {
        // Reject any terminator or edge-arg use.
        let top = fn.blkTermOp[bi];
        if ((top == TERM_BR || top == TERM_SWITCH) && fn.blkCondVal[bi] == cur) { scratchReset(scTmp); return false; }
        if ((top == TERM_RET || top == TERM_YIELD) && fn.blkRetVal[bi] == cur) { scratchReset(scTmp); return false; }
        for (let k = 0; k < fn.blkArg0Count[bi]; k += 1) {
          if (fn.argPool[fn.blkArg0Start[bi] + k] == cur) { scratchReset(scTmp); return false; }
        }
        for (let k = 0; k < fn.blkArg1Count[bi]; k += 1) {
          if (fn.argPool[fn.blkArg1Start[bi] + k] == cur) { scratchReset(scTmp); return false; }
        }

        let ii = fn.blkFirstInst[bi];
        while (ii >= 0) {
          let op = fn.instOp[ii] as i32;
          let ac = fn.instArgCount[ii] as i32;
          let as0 = fn.instArgStart[ii];
          let usesCur = false;
          for (let k = 0; k < ac; k += 1) {
            if (fn.argPool[as0 + k] == cur) { usesCur = true; break; }
          }
          if (usesCur) {
            let dst = fn.instDstVal[ii];
            if (isDerived[cur] != 0u8) {
              if (
                (op == MIR_OP_COPY && ac == 1) ||
                (op == MIR_OP_CAST && ac == 1 && isPtrWrapperCast(fn.instExtra[ii]))
              ) {
                if (dst >= 0 && dst < vc && isDerived[dst] == 0u8) {
                  isDerived[dst] = 1u8;
                  wl[wlTop] = dst;
                  wlTop += 1;
                }
              } else if (op == MIR_OP_INDEX_ADDR && ac == 2 && fn.argPool[as0] == cur && fn.argPool[as0 + 1] != cur) {
                if (dst >= 0 && dst < vc && isAddr[dst] == 0u8) {
                  isAddr[dst] = 1u8;
                  wl[wlTop] = dst;
                  wlTop += 1;
                }
              } else if (
                op == MIR_OP_ADD && ac == 2 &&
                ((fn.argPool[as0] == cur && fn.argPool[as0 + 1] != cur) ||
                 (fn.argPool[as0 + 1] == cur && fn.argPool[as0] != cur))
              ) {
                if (dst >= 0 && dst < vc && isAddr[dst] == 0u8) {
                  isAddr[dst] = 1u8;
                  wl[wlTop] = dst;
                  wlTop += 1;
                }
              } else if (
                (op == MIR_OP_LOAD || op == MIR_OP_ND_LOAD) && ac >= 1 && fn.argPool[as0] == cur
              ) {
                // Direct load from base pointer OK.
              } else if (
                (op == MIR_OP_STORE || op == MIR_OP_ND_STORE) && ac == 2 &&
                fn.argPool[as0] == cur && fn.argPool[as0 + 1] != cur
              ) {
                // Direct store to base pointer OK (pointer itself is not stored as value).
              } else {
                scratchReset(scTmp);
                return false;
              }
            } else {
              // `cur` is an address derived via INDEX_ADDR / ADD; only LOAD/STORE arg0 allowed.
              if ((op == MIR_OP_LOAD || op == MIR_OP_ND_LOAD) && ac >= 1 && fn.argPool[as0] == cur) {
                // OK
              } else if (
                (op == MIR_OP_STORE || op == MIR_OP_ND_STORE) && ac == 2 &&
                fn.argPool[as0] == cur && fn.argPool[as0 + 1] != cur
              ) {
                // OK
              } else {
                scratchReset(scTmp);
                return false;
              }
            }
          }
          ii = fn.instNext[ii];
        }
      }
    }
  }
  scratchReset(scTmp);
  return true;
}

function analyzeCountedLoop(fn: MirFunc, hdr: i32, out: FusionLoop): bool {
  out.reset();
  if (hdr < 0 || hdr >= fn.blkCount) return false;
  unsafe {
    if (fn.blkLoopHeader[hdr] != hdr) return false;
    let depth = fn.blkLoopDepth[hdr];
    if (depth <= 0) return false;
    if (fn.blkTermOp[hdr] != TERM_BR) return false;
    if (fn.blkArg0Count[hdr] != 0 || fn.blkArg1Count[hdr] != 0) return false;

    let pc = fn.blkPredCount[hdr];
    if (pc != 2) return false;
    let pCount = fn.blkParamCount[hdr];
    if (pCount < 1) return false;

    let cond = fn.blkCondVal[hdr];
    if (cond < 0 || cond >= fn.valCount) return false;
    let cdi = fn.valDefInst[cond];
    if (cdi < 0 || fn.instBlockId[cdi] != hdr || (fn.instOp[cdi] as i32) != MIR_OP_ICMP) return false;
    let cc = fn.instExtra[cdi];
    if (cc != MIR_CC_SLT && cc != MIR_CC_ULT) return false;
    if ((fn.instArgCount[cdi] as i32) != 2) return false;
    let ivCmp = fn.argPool[fn.instArgStart[cdi]];
    let bound = fn.argPool[fn.instArgStart[cdi] + 1];
    if (ivCmp < 0 || bound < 0 || ivCmp >= fn.valCount || bound >= fn.valCount) return false;

    // Require header instructions to be only the compare (plus NOP or SP_RESTORE).
    let hi = fn.blkFirstInst[hdr];
    while (hi >= 0) {
      let hop = fn.instOp[hi] as i32;
      if (hi != cdi && hop != MIR_OP_NOP) {
        if (!(hop == MIR_OP_BUILTIN && fn.instExtra[hi] == BUILTIN_MIR_SP_RESTORE)) {
          return false;
        }
      }
      hi = fn.instNext[hi];
    }

    let ivParamIdx = -1;
    let pStart = fn.blkParamStart[hdr];
    for (let k = 0; k < pCount; k += 1) {
      if (fn.argPool[pStart + k] == ivCmp) {
        ivParamIdx = k;
        break;
      }
    }
    if (ivParamIdx < 0) return false;

    let body = fn.blkSucc0[hdr];
    let exitBlk = fn.blkSucc1[hdr];
    if (body < 0 || exitBlk < 0 || body == hdr || exitBlk == hdr || body == exitBlk) return false;
    let regId = fn.blkRegionId[hdr];
    if (fn.blkRegionId[body] != regId || fn.blkRegionId[exitBlk] != regId) return false;
    if (fn.blkLoopDepth[body] != depth || fn.blkLoopDepth[exitBlk] >= depth) return false;
    if (fn.blkPredCount[body] != 1 || fn.blkParamCount[body] != 0) return false;

    let latch = -1;
    if (fn.blkTermOp[body] == TERM_JMP && fn.blkSucc0[body] == hdr) {
      latch = body;
    } else if (fn.blkTermOp[body] == TERM_JMP && fn.blkArg0Count[body] == 0) {
      let nxt = fn.blkSucc0[body];
      if (
        nxt >= 0 && nxt != hdr && nxt != body && nxt != exitBlk &&
        fn.blkRegionId[nxt] == regId && fn.blkLoopDepth[nxt] == depth &&
        fn.blkPredCount[nxt] == 1 && fn.blkParamCount[nxt] == 0 &&
        fn.blkTermOp[nxt] == TERM_JMP && fn.blkSucc0[nxt] == hdr
      ) {
        latch = nxt;
      }
    }
    if (latch < 0) return false;
    if (fn.blkArg0Count[latch] != pCount) return false;

    let ps = fn.blkPredStart[hdr];
    let pr0 = fn.preds[ps];
    let pr1 = fn.preds[ps + 1];
    let pre = -1;
    if (pr0 == latch && pr1 != latch) pre = pr1;
    else if (pr1 == latch && pr0 != latch) pre = pr0;
    else return false;
    if (pre < 0 || pre == hdr || pre == body || pre == latch || fn.blkRegionId[pre] != regId) return false;

      // Bound must be defined outside this loop.
    let bDefBlk = fn.valDefBlock[bound];
    if (bDefBlk < 0 || bDefBlk == hdr || bDefBlk == body || bDefBlk == latch) return false;

    // Extract initial IV value from pre -> hdr edge.
    let ivInit = -1;
    if (fn.blkTermOp[pre] == TERM_JMP && fn.blkSucc0[pre] == hdr && fn.blkArg0Count[pre] == pCount) {
      ivInit = fn.argPool[fn.blkArg0Start[pre] + ivParamIdx];
    } else if (fn.blkTermOp[pre] == TERM_BR) {
      if (fn.blkSucc0[pre] == hdr && fn.blkSucc1[pre] != hdr && fn.blkArg0Count[pre] == pCount) {
        ivInit = fn.argPool[fn.blkArg0Start[pre] + ivParamIdx];
      } else if (fn.blkSucc1[pre] == hdr && fn.blkSucc0[pre] != hdr && fn.blkArg1Count[pre] == pCount) {
        ivInit = fn.argPool[fn.blkArg1Start[pre] + ivParamIdx];
      }
    }
    if (ivInit < 0 || ivInit >= fn.valCount) return false;

    // Verify unit stride increment: ivNext = add(ivCmp, 1) (non-trapping).
    let ivNext = fn.argPool[fn.blkArg0Start[latch] + ivParamIdx];
    if (ivNext < 0 || ivNext >= fn.valCount) return false;
    let incInst = fn.valDefInst[ivNext];
    if (incInst < 0 || (fn.instOp[incInst] as i32) != MIR_OP_ADD) return false;
    if (instOvfMode(fn.instFlags[incInst] as i32) == OVF_TRAP) return false;
    let incBlk = fn.instBlockId[incInst];
    if (incBlk != body && incBlk != latch) return false;
    if ((fn.instArgCount[incInst] as i32) != 2) return false;
    let n0 = fn.argPool[fn.instArgStart[incInst]];
    let n1 = fn.argPool[fn.instArgStart[incInst] + 1];
    let unitOk = (n0 == ivCmp && isConstOneI64(fn, n1)) || (n1 == ivCmp && isConstOneI64(fn, n0));
    if (!unitOk) return false;

    // If latch is separate from body, ensure latch contains only NOP, incInst, or CONST_INT 1.
    if (latch != body) {
      let li = fn.blkFirstInst[latch];
      while (li >= 0) {
        let lop = fn.instOp[li] as i32;
        if (li != incInst && lop != MIR_OP_NOP && !(lop == MIR_OP_CONST_INT && fn.instImm64[li] == (1 as i64))) {
          return false;
        }
        li = fn.instNext[li];
      }
    }

    out.hdr = hdr;
    out.pre = pre;
    out.body = body;
    out.latch = latch;
    out.exitBlk = exitBlk;
    out.regId = regId;
    out.depth = depth;
    out.ivParam = ivCmp;
    out.ivParamIdx = ivParamIdx;
    out.ivInit = ivInit;
    out.bound = bound;
    out.cc = cc;
    out.ivIncInst = incInst;
    out.paramCount = pCount;
  }
  return true;
}

// Walks pure single-pred trampoline blocks starting at `lp1.exitBlk` to locate
// an adjacent consumer loop header `lp2.hdr`.
function findAdjacentConsumerHdr(fn: MirFunc, lp1: FusionLoop): i32 {
  let cur = lp1.exitBlk;
  let steps = 0;
  unsafe {
    while (steps < MAX_MID_BLOCKS && cur >= 0 && cur < fn.blkCount) {
      if (fn.blkRegionId[cur] != lp1.regId || fn.blkLoopDepth[cur] != lp1.depth - 1) return -1;
      if (fn.blkParamCount[cur] != 0 || fn.blkPredCount[cur] != 1) return -1;
      let expectedPred = lp1.hdr if steps == 0 else -1;
      if (expectedPred >= 0 && fn.preds[fn.blkPredStart[cur]] != expectedPred) return -1;

      // Ensure every instruction in the bridge block is pure and non-memory/non-trapping.
      let ii = fn.blkFirstInst[cur];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        if (op != MIR_OP_NOP && !mirIsPureHoistable(fn, ii)) return -1;
        // Also ensure bridge block doesn't consume any value defined inside lp1.
        let ac = fn.instArgCount[ii] as i32;
        let as0 = fn.instArgStart[ii];
        for (let k = 0; k < ac; k += 1) {
          let av = fn.argPool[as0 + k];
          if (av >= 0 && av < fn.valCount && isBlkInLoop(fn.valDefBlock[av], lp1)) return -1;
        }
        ii = fn.instNext[ii];
      }

      if (fn.blkTermOp[cur] != TERM_JMP) return -1;
      let nxt = fn.blkSucc0[cur];
      if (nxt < 0 || nxt >= fn.blkCount) return -1;
      if (fn.blkLoopHeader[nxt] == nxt && fn.blkLoopDepth[nxt] == lp1.depth) {
        return nxt;
      }
      cur = nxt;
      steps += 1;
    }
  }
  return -1;
}

function hasAnyUseOutsideLoop(fn: MirFunc, lp: FusionLoop, val: i32): bool {
  if (val < 0 || val >= fn.valCount) return false;
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    if (isBlkInLoop(bi, lp)) continue;
    unsafe {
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
      if ((top == TERM_BR || top == TERM_SWITCH) && fn.blkCondVal[bi] == val) return true;
      if ((top == TERM_RET || top == TERM_YIELD) && fn.blkRetVal[bi] == val) return true;
      for (let k = 0; k < fn.blkArg0Count[bi]; k += 1) {
        if (fn.argPool[fn.blkArg0Start[bi] + k] == val) return true;
      }
      for (let k = 0; k < fn.blkArg1Count[bi]; k += 1) {
        if (fn.argPool[fn.blkArg1Start[bi] + k] == val) return true;
      }
    }
  }
  return false;
}

function isLoadStoreAliasSafe(
  mod: MirModule,
  fn: MirFunc,
  ldBase: i32,
  ldOff: i32,
  ldEsz: i32,
  ldExact: bool,
  stBase: i32,
  stOff: i32,
  stEsz: i32,
  stExact: bool,
  hasFin: bool,
  tripCount: i32
): bool {
  let ldRoot = stripCopyAndPtrCast(fn, ldBase);
  let stRoot = stripCopyAndPtrCast(fn, stBase);

  // Same base pointer: safe only when both access the exact same element index and size.
  if (ldBase == stBase || ldRoot == stRoot) {
    return ldExact && stExact && ldOff == stOff && ldEsz == stEsz;
  }

  let spanL = (tripCount * ldEsz) if (hasFin && tripCount > 0 && ldOff == 0) else 0;
  let spanS = (tripCount * stEsz) if (hasFin && tripCount > 0 && stOff == 0) else 0;
  if (areDistinctMirBases(mod, fn, ldRoot, stRoot, spanL, spanS)) return true;

  // Distinct non-escaping local heap/arena allocations never alias each other or any other pointer.
  let ldKind = classifyLocalAllocRoot(mod, fn, ldRoot);
  let stKind = classifyLocalAllocRoot(mod, fn, stRoot);
  if (ldKind == TMP_ALLOC_CALL && isLocalAllocNonEscaping(mod, fn, ldRoot)) return true;
  if (stKind == TMP_ALLOC_CALL && isLocalAllocNonEscaping(mod, fn, stRoot)) return true;

  return false;
}

function tryFusePair(mod: MirModule, fn: MirFunc, lp1: FusionLoop, lp2: FusionLoop): bool {
  // 1. Producer must have only the IV block param and identical loop shape/bounds.
  if (lp1.paramCount != 1) return false;
  if (lp1.cc != lp2.cc) return false;
  if (lp1.depth != lp2.depth || lp1.regId != lp2.regId) return false;
  unsafe {
    if (fn.valTy[lp1.ivParam] != fn.valTy[lp2.ivParam]) return false;
  }
  if (!isConstZeroI64(fn, lp1.ivInit) || !isConstZeroI64(fn, lp2.ivInit)) {
    if (!sameConstOrVal(fn, lp1.ivInit, lp2.ivInit)) return false;
  }
  if (!sameConstOrVal(fn, lp1.bound, lp2.bound)) return false;

  let scTmp = scratchMark();
  unsafe {
    let initBuf = scratchAlloc(8) as i64*;
    let bndBuf = scratchAlloc(8) as i64*;
    let hasFin = false;
    let tripCount = 0;
    if (getConstI64(fn, lp1.ivInit, initBuf) && getConstI64(fn, lp1.bound, bndBuf)) {
      let lo64 = initBuf[0];
      let hi64 = bndBuf[0];
      if (lo64 == (0 as i64) && hi64 >= (0 as i64) && hi64 <= (1000000 as i64)) {
        hasFin = true;
        tripCount = hi64 as i32;
      }
    }

    // 2. Scan producer body: require exactly 1 store to a fresh local buffer `tmp` at [iv1],
    //    only pure ops + affine loads, zero traps/calls/side effects, zero external uses.
    let tmpStore1 = -1;
    let tmpBase1 = -1;
    let tmpRoot = -1;
    let tmpElemTy = -1;
    let tmpElemSz = 0;
    let tmpStoreVal1 = -1;

    let prodLdBases = scratchAlloc((MAX_LOOP_LOADS as usize) * 4) as i32*;
    let prodLdOffs = scratchAlloc((MAX_LOOP_LOADS as usize) * 4) as i32*;
    let prodLdEszs = scratchAlloc((MAX_LOOP_LOADS as usize) * 4) as i32*;
    let prodLdExacts = scratchAlloc(MAX_LOOP_LOADS as usize) as u8*;
    let prodLdCount = 0;

    let baseBuf = scratchAlloc(4) as i32*;
    let offBuf = scratchAlloc(4) as i32*;
    let eszBuf = scratchAlloc(4) as i32*;
    let exactBuf = scratchAlloc(1) as u8*;

    let ii = fn.blkFirstInst[lp1.body];
    while (ii >= 0) {
      let op = fn.instOp[ii] as i32;
      let flags = fn.instFlags[ii] as i32;
      let dst = fn.instDstVal[ii];
      if (dst >= 0 && (fn.getValFlags(dst) & VF_LINEAR) != 0) {
        scratchReset(scTmp);
        return false;
      }
      if (dst >= 0 && hasAnyUseOutsideLoop(fn, lp1, dst)) {
        scratchReset(scTmp);
        return false;
      }
      if (op == MIR_OP_STORE || op == MIR_OP_ND_STORE) {
        if (tmpStore1 >= 0 || instIsVolatile(flags) || (fn.instArgCount[ii] as i32) != 2) {
          scratchReset(scTmp);
          return false;
        }
        let ptrV = fn.argPool[fn.instArgStart[ii]];
        let valV = fn.argPool[fn.instArgStart[ii] + 1];
        if (valV < 0 || valV >= fn.valCount) {
          scratchReset(scTmp);
          return false;
        }
        let vTy = fn.valTy[valV];
        let esz = elemSizeForScalarTy(vTy);
        if (esz <= 0) {
          scratchReset(scTmp);
          return false;
        }
        if (!extractAffineElemPtr(fn, ptrV, lp1.ivParam, esz, baseBuf, offBuf, eszBuf, exactBuf)) {
          scratchReset(scTmp);
          return false;
        }
        if (exactBuf[0] == 0u8 || offBuf[0] != 0 || eszBuf[0] != esz) {
          scratchReset(scTmp);
          return false;
        }
        let rootV = stripCopyAndPtrCast(fn, baseBuf[0]);
        if (classifyLocalAllocRoot(mod, fn, rootV) == TMP_NONE) {
          scratchReset(scTmp);
          return false;
        }
        tmpStore1 = ii;
        tmpBase1 = baseBuf[0];
        tmpRoot = rootV;
        tmpElemTy = vTy;
        tmpElemSz = esz;
        tmpStoreVal1 = valV;
      } else if (op == MIR_OP_LOAD || op == MIR_OP_ND_LOAD) {
        if (instIsVolatile(flags) || (fn.instArgCount[ii] as i32) < 1) {
          scratchReset(scTmp);
          return false;
        }
        let lTy = fn.instTy[ii];
        let esz = elemSizeForScalarTy(lTy);
        if (esz <= 0) {
          scratchReset(scTmp);
          return false;
        }
        let ptrV = fn.argPool[fn.instArgStart[ii]];
        if (!extractAffineElemPtr(fn, ptrV, lp1.ivParam, esz, baseBuf, offBuf, eszBuf, exactBuf)) {
          scratchReset(scTmp);
          return false;
        }
        if (prodLdCount >= MAX_LOOP_LOADS) {
          scratchReset(scTmp);
          return false;
        }
        prodLdBases[prodLdCount] = baseBuf[0];
        prodLdOffs[prodLdCount] = offBuf[0];
        prodLdEszs[prodLdCount] = eszBuf[0];
        prodLdExacts[prodLdCount] = exactBuf[0];
        prodLdCount += 1;
      } else if (ii == lp1.ivIncInst) {
        // Skip IV increment; validated in analyzeCountedLoop.
      } else if (!isSafePureProducerInst(fn, ii)) {
        scratchReset(scTmp);
        return false;
      }
      ii = fn.instNext[ii];
    }

    if (tmpStore1 < 0 || tmpRoot < 0 || tmpBase1 < 0) {
      scratchReset(scTmp);
      return false;
    }

    // Ensure no producer load reads from `tmpRoot` (no loop-carried self-dependency on `tmp`).
    for (let k = 0; k < prodLdCount; k += 1) {
      if (stripCopyAndPtrCast(fn, prodLdBases[k]) == tmpRoot) {
        scratchReset(scTmp);
        return false;
      }
    }

    // Ensure `tmpRoot` is strictly defined before Loop 1 (dominates lp1.pre or in lp1.pre).
    let tmpDefBlk = fn.valDefBlock[tmpRoot];
    if (tmpDefBlk < 0 || isBlkInLoop(tmpDefBlk, lp1) || isBlkInLoop(tmpDefBlk, lp2)) {
      scratchReset(scTmp);
      return false;
    }

    // 3. Scan consumer body: find all loads of `tmp[iv2]`, reject any unsafe op or store to `tmp`.
    let tmpLoadInsts = scratchAlloc((MAX_LOOP_LOADS as usize) * 4) as i32*;
    let tmpLoadCount = 0;
    let consStBases = scratchAlloc((MAX_LOOP_STORES as usize) * 4) as i32*;
    let consStOffs = scratchAlloc((MAX_LOOP_STORES as usize) * 4) as i32*;
    let consStEszs = scratchAlloc((MAX_LOOP_STORES as usize) * 4) as i32*;
    let consStExacts = scratchAlloc(MAX_LOOP_STORES as usize) as u8*;
    let consStCount = 0;

    ii = fn.blkFirstInst[lp2.body];
    while (ii >= 0) {
      let op = fn.instOp[ii] as i32;
      let flags = fn.instFlags[ii] as i32;
      if (op == MIR_OP_LOAD || op == MIR_OP_ND_LOAD) {
        if (instIsVolatile(flags) || (fn.instArgCount[ii] as i32) < 1) {
          scratchReset(scTmp);
          return false;
        }
        let ptrV = fn.argPool[fn.instArgStart[ii]];
        let lTy = fn.instTy[ii];
        let esz = elemSizeForScalarTy(lTy);
        let pRoot = stripCopyAndPtrCast(fn, ptrV);
        if (pRoot == tmpRoot) {
          // Direct unindexed load from `tmp` is not elementwise `tmp[i]`.
          scratchReset(scTmp);
          return false;
        }
        if (esz > 0 && extractAffineElemPtr(fn, ptrV, lp2.ivParam, esz, baseBuf, offBuf, eszBuf, exactBuf)) {
          if (stripCopyAndPtrCast(fn, baseBuf[0]) == tmpRoot) {
            if (exactBuf[0] == 0u8 || offBuf[0] != 0 || lTy != tmpElemTy || eszBuf[0] != tmpElemSz) {
              scratchReset(scTmp);
              return false;
            }
            if (tmpLoadCount >= MAX_LOOP_LOADS) {
              scratchReset(scTmp);
              return false;
            }
            tmpLoadInsts[tmpLoadCount] = ii;
            tmpLoadCount += 1;
          }
        }
      } else if (op == MIR_OP_STORE || op == MIR_OP_ND_STORE) {
        if (instIsVolatile(flags) || (fn.instArgCount[ii] as i32) != 2) {
          scratchReset(scTmp);
          return false;
        }
        let ptrV = fn.argPool[fn.instArgStart[ii]];
        let valV = fn.argPool[fn.instArgStart[ii] + 1];
        if (valV < 0 || valV >= fn.valCount) {
          scratchReset(scTmp);
          return false;
        }
        let esz = elemSizeForScalarTy(fn.valTy[valV]);
        if (esz <= 0) {
          scratchReset(scTmp);
          return false;
        }
        if (!extractAffineElemPtr(fn, ptrV, lp2.ivParam, esz, baseBuf, offBuf, eszBuf, exactBuf)) {
          scratchReset(scTmp);
          return false;
        }
        if (stripCopyAndPtrCast(fn, baseBuf[0]) == tmpRoot) {
          scratchReset(scTmp);
          return false;
        }
        if (consStCount >= MAX_LOOP_STORES) {
          scratchReset(scTmp);
          return false;
        }
        consStBases[consStCount] = baseBuf[0];
        consStOffs[consStCount] = offBuf[0];
        consStEszs[consStCount] = eszBuf[0];
        consStExacts[consStCount] = exactBuf[0];
        consStCount += 1;
      } else if (ii == lp2.ivIncInst) {
        // OK
      } else if (!isSafeConsumerNonMemInst(fn, ii)) {
        scratchReset(scTmp);
        return false;
      }
      ii = fn.instNext[ii];
    }

    if (tmpLoadCount == 0) {
      scratchReset(scTmp);
      return false;
    }

    // 4. Prove non-aliasing between EVERY producer load and EVERY consumer store.
    for (let li = 0; li < prodLdCount; li += 1) {
      for (let si = 0; si < consStCount; si += 1) {
        if (
          !isLoadStoreAliasSafe(
            mod, fn,
            prodLdBases[li], prodLdOffs[li], prodLdEszs[li], prodLdExacts[li] != 0u8,
            consStBases[si], consStOffs[si], consStEszs[si], consStExacts[si] != 0u8,
            hasFin, tripCount
          )
        ) {
          scratchReset(scTmp);
          return false;
        }
      }
    }

    // 5. Prove `tmpRoot` strictly does NOT escape and has NO uses anywhere outside:
    //      - COPY / pointer CAST wrapper chain (`isTmpDerived`)
    //      - address computations (`isTmpAddr`) strictly in lp1.body (for `tmpStore1`)
    //        or in lp2.body (for `tmpLoadInsts`)
    //      - the single `tmpStore1` in lp1.body
    //      - the elementwise `tmpLoadInsts` in lp2.body
    let vc = fn.valCount;
    let isTmpDerived = scratchAlloc((vc + 1) as usize) as u8*;
    let isTmpAddr = scratchAlloc((vc + 1) as usize) as u8*;
    let wl = scratchAlloc(((vc + 1) as usize) * 4) as i32*;
    for (let v = 0; v <= vc; v += 1) {
      isTmpDerived[v] = 0u8;
      isTmpAddr[v] = 0u8;
    }
    isTmpDerived[tmpRoot] = 1u8;
    wl[0] = tmpRoot;
    let wlTop = 1;

    while (wlTop > 0) {
      wlTop -= 1;
      let cur = wl[wlTop];
      for (let bi = 0; bi < fn.blkCount; bi += 1) {
        let top = fn.blkTermOp[bi];
        if ((top == TERM_BR || top == TERM_SWITCH) && fn.blkCondVal[bi] == cur) { scratchReset(scTmp); return false; }
        if ((top == TERM_RET || top == TERM_YIELD) && fn.blkRetVal[bi] == cur) { scratchReset(scTmp); return false; }
        for (let k = 0; k < fn.blkArg0Count[bi]; k += 1) {
          if (fn.argPool[fn.blkArg0Start[bi] + k] == cur) { scratchReset(scTmp); return false; }
        }
        for (let k = 0; k < fn.blkArg1Count[bi]; k += 1) {
          if (fn.argPool[fn.blkArg1Start[bi] + k] == cur) { scratchReset(scTmp); return false; }
        }
        let ki = fn.blkFirstInst[bi];
        while (ki >= 0) {
          let kop = fn.instOp[ki] as i32;
          let kac = fn.instArgCount[ki] as i32;
          let kas = fn.instArgStart[ki];
          let usesCur = false;
          for (let k = 0; k < kac; k += 1) {
            if (fn.argPool[kas + k] == cur) { usesCur = true; break; }
          }
          if (usesCur) {
            let kdst = fn.instDstVal[ki];
            if (isTmpDerived[cur] != 0u8) {
              if (
                (kop == MIR_OP_COPY && kac == 1) ||
                (kop == MIR_OP_CAST && kac == 1 && isPtrWrapperCast(fn.instExtra[ki]))
              ) {
                if (kdst >= 0 && kdst < vc && isTmpDerived[kdst] == 0u8) {
                  isTmpDerived[kdst] = 1u8;
                  wl[wlTop] = kdst;
                  wlTop += 1;
                }
              } else if (
                (bi == lp1.body || bi == lp2.body) &&
                ((kop == MIR_OP_INDEX_ADDR && kac == 2 && fn.argPool[kas] == cur && fn.argPool[kas + 1] != cur) ||
                 (kop == MIR_OP_ADD && kac == 2 &&
                  ((fn.argPool[kas] == cur && fn.argPool[kas + 1] != cur) ||
                   (fn.argPool[kas + 1] == cur && fn.argPool[kas] != cur))))
              ) {
                let wantIv = lp1.ivParam if bi == lp1.body else lp2.ivParam;
                if (
                  kdst >= 0 && kdst < vc &&
                  extractAffineElemPtr(fn, kdst, wantIv, tmpElemSz, baseBuf, offBuf, eszBuf, exactBuf) &&
                  exactBuf[0] != 0u8 && offBuf[0] == 0 && eszBuf[0] == tmpElemSz
                ) {
                  if (isTmpAddr[kdst] == 0u8) {
                    isTmpAddr[kdst] = 1u8;
                    wl[wlTop] = kdst;
                    wlTop += 1;
                  }
                } else {
                  scratchReset(scTmp);
                  return false;
                }
              } else {
                scratchReset(scTmp);
                return false;
              }
            } else {
              // `cur` is in `isTmpAddr`: may ONLY be arg0 of `tmpStore1` or one of `tmpLoadInsts`.
              let allowed = false;
              if (ki == tmpStore1 && fn.argPool[kas] == cur && fn.argPool[kas + 1] != cur) {
                allowed = true;
              } else {
                for (let tl = 0; tl < tmpLoadCount; tl += 1) {
                  if (ki == tmpLoadInsts[tl] && fn.argPool[kas] == cur) {
                    allowed = true;
                    break;
                  }
                }
              }
              if (!allowed) {
                scratchReset(scTmp);
                return false;
              }
            }
          }
          ki = fn.instNext[ki];
        }
      }
    }

    // 6. All safety checks passed! Clone producer body instructions to the START of lp2.body.
    let origValCount = fn.valCount;
    let cloneMap = scratchAlloc(((origValCount + 1) as usize) * 4) as i32*;
    for (let v = 0; v <= origValCount; v += 1) {
      cloneMap[v] = v;
    }
    cloneMap[lp1.ivParam] = lp2.ivParam;

    let origBody2First = fn.blkFirstInst[lp2.body];
    let origBody2Last = fn.blkLastInst[lp2.body];
    if (origBody2First < 0 || origBody2Last < 0) {
      scratchReset(scTmp);
      return false;
    }

    let bld = new MirBuilder(mod, fn);
    bld.positionAtBlock(lp2.body);
    let argsBuf = scratchAlloc(32 * 4) as i32*;
    let argsCap = 32;
    let clonedCount = 0;

    ii = fn.blkFirstInst[lp1.body];
    while (ii >= 0) {
      let op = fn.instOp[ii] as i32;
      let dst = fn.instDstVal[ii];
      let skip = (
        op == MIR_OP_NOP ||
        ii == tmpStore1 ||
        ii == lp1.ivIncInst ||
        (dst >= 0 && dst < origValCount && (isTmpAddr[dst] != 0u8 || isTmpDerived[dst] != 0u8))
      );
      if (!skip) {
        let ac = fn.instArgCount[ii] as i32;
        if (ac > argsCap) {
          argsCap = ac;
          argsBuf = scratchAlloc((argsCap as usize) * 4) as i32*;
        }
        let as0 = fn.instArgStart[ii];
        for (let k = 0; k < ac; k += 1) {
          let av = fn.argPool[as0 + k];
          argsBuf[k] = cloneMap[av] if (av >= 0 && av < origValCount) else av;
        }
        let flags = fn.instFlags[ii] as i32;
        let extra = fn.instExtra[ii];
        let imm64 = fn.instImm64[ii];
        let locId = fn.getInstLocId(ii);
        let ty = fn.instTy[ii];
        let newDst = bld.appendInstN(op, ty, flags, extra, imm64, locId, argsBuf, ac);
        if (dst >= 0 && dst < origValCount && newDst >= 0) {
          cloneMap[dst] = newDst;
          if (fn.hasValMeta != 0) {
            fn.setValMetaAll(
              newDst,
              fn.getValAliasRegion(dst),
              fn.getValAddrSpace(dst),
              fn.getValUniformity(dst),
              fn.getValSecLabel(dst),
              fn.getValFlags(dst)
            );
          }
        }
        clonedCount += 1;
      }
      ii = fn.instNext[ii];
    }

    // Splice newly appended producer instructions [firstNew .. lastNew] before origBody2First.
    if (clonedCount > 0) {
      let firstNew = fn.instNext[origBody2Last];
      let lastNew = fn.blkLastInst[lp2.body];
      if (firstNew >= 0 && lastNew >= 0) {
        fn.instNext[origBody2Last] = -1;
        fn.instPrev[firstNew] = -1;
        fn.instNext[lastNew] = origBody2First;
        fn.instPrev[origBody2First] = lastNew;
        fn.blkFirstInst[lp2.body] = firstNew;
        fn.blkLastInst[lp2.body] = origBody2Last;
      }
    }

    let fusedVal = cloneMap[tmpStoreVal1] if (tmpStoreVal1 >= 0 && tmpStoreVal1 < origValCount) else tmpStoreVal1;

    // 7. Replace all `tmp[iv2]` loads in lp2.body with `fusedVal` and unlink them.
    let replMap = mirInitValMap(fn.valCount);
    for (let tl = 0; tl < tmpLoadCount; tl += 1) {
      let lInst = tmpLoadInsts[tl];
      let lDst = fn.instDstVal[lInst];
      if (lDst >= 0 && lDst < fn.valCount) {
        replMap[lDst] = fusedVal;
      }
      mirUnlinkInst(fn, lInst);
    }
    mirReplaceAllUses(fn, replMap);

    // Unlink dead `tmpAddr` instructions in lp2.body.
    let ci = fn.blkFirstInst[lp2.body];
    while (ci >= 0) {
      let nxt = fn.instNext[ci];
      let cdst = fn.instDstVal[ci];
      if (cdst >= 0 && cdst < origValCount && isTmpAddr[cdst] != 0u8) {
        mirUnlinkInst(fn, ci);
      }
      ci = nxt;
    }

    // 8. Rewire lp1.pre -> lp1.exitBlk (skipping Loop 1 completely) and clear Loop 1 blocks.
    let pre = lp1.pre;
    if (fn.blkTermOp[pre] == TERM_JMP && fn.blkSucc0[pre] == lp1.hdr) {
      fn.blkSucc0[pre] = lp1.exitBlk;
      fn.blkArg0Count[pre] = 0;
    } else if (fn.blkTermOp[pre] == TERM_BR) {
      if (fn.blkSucc0[pre] == lp1.hdr) {
        fn.blkSucc0[pre] = lp1.exitBlk;
        fn.blkArg0Count[pre] = 0;
      }
      if (fn.blkSucc1[pre] == lp1.hdr) {
        fn.blkSucc1[pre] = lp1.exitBlk;
        fn.blkArg1Count[pre] = 0;
      }
    }

    // Unlink all instructions in lp1.hdr, lp1.body, lp1.latch and mark unreachable.
    for (let p = 0; p < 3; p += 1) {
      let bid = -1;
      if (p == 0) bid = lp1.hdr;
      else if (p == 1) bid = lp1.body;
      else if (lp1.latch != lp1.body) bid = lp1.latch;
      if (bid < 0) continue;
      let ri = fn.blkFirstInst[bid];
      while (ri >= 0) {
        let nxt = fn.instNext[ri];
        mirUnlinkInst(fn, ri);
        ri = nxt;
      }
      fn.blkFirstInst[bid] = -1;
      fn.blkLastInst[bid] = -1;
      fn.blkInstCount[bid] = 0;
      fn.blkParamCount[bid] = 0;
      fn.blkTermOp[bid] = TERM_UNREACHABLE;
      fn.blkCondVal[bid] = -1;
      fn.blkRetVal[bid] = -1;
      fn.blkSucc0[bid] = -1;
      fn.blkSucc1[bid] = -1;
      fn.blkArg0Count[bid] = 0;
      fn.blkArg1Count[bid] = 0;
      fn.blkSwitchCount[bid] = 0;
    }

    // 9. Dead temporary elimination: unlink `tmpRoot` allocation and all `tmpDerived` copy/casts.
    for (let v = 0; v < origValCount; v += 1) {
      if (isTmpDerived[v] != 0u8) {
        let di = fn.valDefInst[v];
        if (di >= 0 && fn.instBlockId[di] >= 0) {
          mirUnlinkInst(fn, di);
        }
      }
    }

    fn.cfgDirty = 1;
  }
  scratchReset(scTmp);
  mirAnalyzeFunc(fn);
  return true;
}

export function mirRunFusion(mod: MirModule, fn: MirFunc): i32 {
  if (fn.blkCount < 4 || fn.valCount <= 0 || fn.cc == CC_KERNEL) return 0;
  let fused = 0;
  let lp1 = new FusionLoop();
  let lp2 = new FusionLoop();

  for (let iter = 0; iter < MAX_FUSION_ITERS; iter += 1) {
    if (fn.cfgDirty != 0) mirAnalyzeFunc(fn);
    let didFuse = false;
    let scTmp = scratchMark();
    unsafe {
      let rpoSnap = scratchAlloc(((fn.rpoCount + 1) as usize) * 4) as i32*;
      let rpoCnt = fn.rpoCount;
      for (let i = 0; i < rpoCnt; i += 1) {
        rpoSnap[i] = fn.rpo[i];
      }
      for (let ri = 0; ri < rpoCnt; ri += 1) {
        let h1 = rpoSnap[ri];
        if (!analyzeCountedLoop(fn, h1, lp1)) continue;
        let h2 = findAdjacentConsumerHdr(fn, lp1);
        if (h2 < 0 || h2 == h1) continue;
        if (!mirDominates(fn, h1, h2)) continue;
        if (!analyzeCountedLoop(fn, h2, lp2)) continue;
        if (tryFusePair(mod, fn, lp1, lp2)) {
          fused += 1;
          didFuse = true;
          break;
        }
      }
    }
    scratchReset(scTmp);
    if (!didFuse) break;
  }
  return fused;
}

export function runMirFusion(mod: MirModule): bool {
  let anyFused = false;
  for (let i = 0; i < mod.fnCount; i += 1) {
    let fn = mod.getFunc(i);
    if (fn.blkCount <= 0 || fn.cc == CC_KERNEL) continue;
    if (mirRunFusion(mod, fn) > 0) {
      anyFused = true;
    }
  }
  return anyFused;
}

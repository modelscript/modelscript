// SPDX-License-Identifier: AGPL-3.0-or-later
// Target-aware RISC-V 32-bit (RV32IM) SSA Register Allocator, Instruction Selection, and Emitter.
import { alloc } from "../../stage0/arena";
import {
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
  isPtrType,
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
  OP_SELECT,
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
  TERM_UNREACHABLE,
  VF_CONST,
  VF_VEC2,
  ssaBlockPtr,
  ssaComputeDomTree,
  ssaComputeRpoAndPreds,
  ssaDominates,
  ssaInstPtr,
} from "../../src/ir/ssa-ir";
import {
  RFixup,
  RState,
  addRFixup,
  rLen,
  rPatchB,
  rPatchJ,
  rU32,
} from "./codegen";

// RV32I GPR numbers
const RV_ZERO: i32 = 0;
const RV_RA: i32 = 1;
const RV_SP: i32 = 2;
const RV_S0: i32 = 8;
const RV_S1: i32 = 9;
const RV_A0: i32 = 10;
const RV_A1: i32 = 11;
const RV_A2: i32 = 12;
const RV_A7: i32 = 17;
const RV_T5: i32 = 30; // Scratch 0 (reserved)
const RV_T6: i32 = 31; // Scratch 1 (reserved)

// Unified location encoding:
//   0..31     -> GPR x0..x31
//   32 + slot -> stack spill slot
//   -1        -> dead / unassigned
const LOC_SPILL_BASE: i32 = 32;

const PATCH_J: i32 = 0;
const PATCH_B: i32 = 1;

struct Rv32RegAlloc {
  valLocPtr: ptr<i32>;
  valUseCountPtr: ptr<i32>;
  usedCalleeSavedMask: i32;
  spillSlotCount: i32;
  hasCalls: i32;
  maxOutStackArgs: i32;
}

struct RvEmitCtx {
  st: RState;
  b: usize;
  f: SsaFunc;
  ra: Rv32RegAlloc;
  hasFrame: i32;
  saveRa: i32;
  savedCount: i32;
  savedRegs: ptr<i32>;
  frameSize: i32;
  spillBase: i32;
  saveBase: i32;
  isShortBranchFn: i32;
  blkOffsets: ptr<i32>;
  jmpPatches: ptr<i32>;
  jmpTargets: ptr<i32>;
  jmpKinds: ptr<i32>;
  jmpPatchCount: i32;
  jmpPatchCap: i32;
  pcDst: ptr<i32>;
  pcSrc: ptr<i32>;
  pcCap: i32;
}

struct RvMemAddr {
  base: i32;
  off: i32;
}

// ---------- Low-Level RV32IM Machine Encoders ----------

@unsafe
function rvR(funct7: i32, rs2: i32, rs1: i32, funct3: i32, rd: i32): i32 {
  return (funct7 << 25) | (rs2 << 20) | (rs1 << 15) | (funct3 << 12) | (rd << 7) | 0x33;
}

@unsafe
function rvI(imm: i32, rs1: i32, funct3: i32, rd: i32, opcode: i32): i32 {
  return ((imm & 0xFFF) << 20) | (rs1 << 15) | (funct3 << 12) | (rd << 7) | opcode;
}

@unsafe
function rvS(imm: i32, rs2: i32, rs1: i32, funct3: i32): i32 {
  return (((imm >> 5) & 0x7F) << 25) | (rs2 << 20) | (rs1 << 15) | (funct3 << 12) | ((imm & 0x1F) << 7) | 0x23;
}

@unsafe
function rvU(imm20: i32, rd: i32, opcode: i32): i32 {
  return (imm20 << 12) | (rd << 7) | opcode;
}

@unsafe
function rvJWord(rd: i32, delta: i32): i32 {
  let b20: i32 = (delta >> 20) & 1;
  let b10_1: i32 = (delta >> 1) & 0x3FF;
  let b11: i32 = (delta >> 11) & 1;
  let b19_12: i32 = (delta >> 12) & 0xFF;
  return (b20 << 31) | (b10_1 << 21) | (b11 << 20) | (b19_12 << 12) | (rd << 7) | 0x6F;
}

@unsafe
function rvBWord(funct3: i32, rs1: i32, rs2: i32, delta: i32): i32 {
  let b12: i32 = (delta >> 12) & 1;
  let b10_5: i32 = (delta >> 5) & 0x3F;
  let b4_1: i32 = (delta >> 1) & 0xF;
  let b11: i32 = (delta >> 11) & 1;
  return (b12 << 31) | (b10_5 << 25) | (rs2 << 20) | (rs1 << 15) | (funct3 << 12) | (b4_1 << 8) | (b11 << 7) | 0x63;
}

@unsafe
function addRStrFixupLocal(head: usize, patchOffset: i32, strPtr: usize, strLen: i32): usize {
  let f: RFixup = changetype<RFixup>(alloc(sizeof(RFixup)));
  f.patchOffset = patchOffset;
  f.targetIdx = 0;
  f.ptr = strPtr;
  f.len = strLen;
  f.isBranch = 0;
  f.next = head;
  return f as usize;
}

@unsafe
function fitsImm12(v: i32): bool {
  return v >= -2048 && v <= 2047;
}

@unsafe
function emitMovImm32(b: usize, rd: i32, val: i32): void {
  if (rd == RV_ZERO) return;
  if (fitsImm12(val)) {
    rU32(b, rvI(val, RV_ZERO, 0, rd, 0x13)); // addi rd, zero, val
    return;
  }
  let hi20: i32 = (val + 0x800) >> 12;
  let lo12: i32 = val - (hi20 << 12);
  rU32(b, rvU(hi20, rd, 0x37)); // lui rd, hi20
  if (lo12 != 0) rU32(b, rvI(lo12, rd, 0, rd, 0x13)); // addi rd, rd, lo12
}

@unsafe
function emitMovRR(b: usize, dst: i32, src: i32): void {
  if (dst == src || dst == RV_ZERO) return;
  rU32(b, rvI(0, src, 0, dst, 0x13)); // addi dst, src, 0
}

@unsafe
function emitLoadSpOff(b: usize, rd: i32, spOff: i32): void {
  if (fitsImm12(spOff)) {
    rU32(b, rvI(spOff, RV_SP, 2, rd, 0x03)); // lw rd, spOff(sp)
    return;
  }
  emitMovImm32(b, rd, spOff);
  rU32(b, rvR(0, rd, RV_SP, 0, rd)); // add rd, sp, rd
  rU32(b, rvI(0, rd, 2, rd, 0x03)); // lw rd, 0(rd)
}

@unsafe
function emitStoreSpOff(b: usize, spOff: i32, rs: i32): void {
  if (fitsImm12(spOff)) {
    rU32(b, rvS(spOff, rs, RV_SP, 2)); // sw rs, spOff(sp)
    return;
  }
  let tmp: i32 = rs == RV_T6 ? RV_T5 : RV_T6;
  emitMovImm32(b, tmp, spOff);
  rU32(b, rvR(0, tmp, RV_SP, 0, tmp)); // add tmp, sp, tmp
  rU32(b, rvS(0, rs, tmp, 2)); // sw rs, 0(tmp)
}

// ---------- Eligibility Pre-Check ----------

@unsafe
function isUnsupportedRv32Type(ty: i32): bool {
  return ty == TY_I64 || ty == TY_U64 || ty == TY_F32 || ty == TY_F64;
}

@unsafe
function isSsaEligibleRv32(f: SsaFunc): bool {
  if (f.blockCount <= 0) return false;
  if (isUnsupportedRv32Type(f.retType)) return false;

  for (let bi: i32 = 0; bi < f.blockCount; bi++) {
    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bi));
    for (let pi: i32 = 0; pi < blk.paramCount; pi++) {
      let pv: i32 = f.blockParamsPtr[blk.paramStart + pi];
      if (pv >= 0 && pv < f.valCount) {
        if (isUnsupportedRv32Type(f.valTypePtr[pv])) return false;
        if ((f.valFlagsPtr[pv] & VF_VEC2) != 0) return false;
      }
    }

    let iid: i32 = blk.firstInst;
    while (iid >= 0) {
      let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, iid));
      let nextIid: i32 = inst.nextInst;
      let op: i32 = inst.op;
      if (op != OP_NOP && (inst.flags & IF_DEAD) == 0) {
        // Reject float ops
        if (
          op == OP_CONST_F64 ||
          (op >= OP_FADD && op <= OP_FNEG) ||
          op == OP_FCMP ||
          op == OP_ITOF ||
          op == OP_FTOI
        ) {
          return false;
        }
        // Reject vector ops
        if (op >= OP_VEC_LOAD && op <= OP_VEC_HADD) {
          return false;
        }
        // Reject 64-bit integer and float types
        if (isUnsupportedRv32Type(inst.ty)) return false;
        if (inst.dstVal >= 0 && inst.dstVal < f.valCount) {
          if ((f.valFlagsPtr[inst.dstVal] & VF_VEC2) != 0) return false;
          // Note: ssa-lower sets valTypePtr[dstVal] = TY_I64 on void OP_CALL placeholders
          if (!(op == OP_CALL && inst.ty == TY_VOID)) {
            if (isUnsupportedRv32Type(f.valTypePtr[inst.dstVal])) return false;
          }
        }

        if (op == OP_CALL) {
          let fnIdx: i32 = inst.aux;
          if (fnIdx < 0 && fnIdx != BUILTIN_HOST_PRINT && fnIdx != BUILTIN_HOST_EXIT) {
            return false;
          }
          for (let ai: i32 = 0; ai < inst.arg1; ai++) {
            let av: i32 = f.callArgsPtr[inst.arg0 + ai];
            if (av >= 0 && av < f.valCount && isUnsupportedRv32Type(f.valTypePtr[av])) {
              return false;
            }
          }
        } else {
          if (inst.arg0 >= 0 && inst.arg0 < f.valCount && isUnsupportedRv32Type(f.valTypePtr[inst.arg0])) return false;
          if (inst.arg1 >= 0 && inst.arg1 < f.valCount && isUnsupportedRv32Type(f.valTypePtr[inst.arg1])) return false;
          if (inst.arg2 >= 0 && inst.arg2 < f.valCount && isUnsupportedRv32Type(f.valTypePtr[inst.arg2])) return false;
        }

        if (op == OP_LOAD || op == OP_STORE) {
          let auxTy: i32 = inst.aux & 65535;
          let memTy: i32 = auxTy != 0 ? auxTy : inst.ty;
          if (isUnsupportedRv32Type(memTy)) return false;
        }
        if (op == OP_SEXT) {
          if (isUnsupportedRv32Type(inst.aux)) return false;
        }
      }
      iid = nextIid;
    }

    if (blk.termOp == TERM_BR && blk.condVal >= 0 && blk.condVal < f.valCount) {
      if (isUnsupportedRv32Type(f.valTypePtr[blk.condVal])) return false;
    }
    if (blk.termOp == TERM_RET && blk.retVal >= 0 && blk.retVal < f.valCount) {
      if (isUnsupportedRv32Type(f.valTypePtr[blk.retVal])) return false;
    }
  }
  return true;
}

// ---------- RV32IM Linear Scan Register Allocator ----------

@unsafe
function isRv32CalleeSaved(reg: i32): bool {
  return reg == RV_S0 || reg == RV_S1 || (reg >= 18 && reg <= 27);
}

@unsafe
function isRv32Allocatable(reg: i32): bool {
  return reg >= 5 && reg <= 29;
}

// Caller-saved pool (13 regs): t0..t4 first so a0..a7 remain available for parameter/return hints
@unsafe
function callerGprAt(idx: i32): i32 {
  if (idx == 0) return 5;   // t0
  if (idx == 1) return 6;   // t1
  if (idx == 2) return 7;   // t2
  if (idx == 3) return 28;  // t3
  if (idx == 4) return 29;  // t4
  if (idx == 5) return 10;  // a0
  if (idx == 6) return 11;  // a1
  if (idx == 7) return 12;  // a2
  if (idx == 8) return 13;  // a3
  if (idx == 9) return 14;  // a4
  if (idx == 10) return 15; // a5
  if (idx == 11) return 16; // a6
  return 17;                // a7
}

// Callee-saved pool (12 regs): s0..s1, s2..s11
@unsafe
function calleeGprAt(idx: i32): i32 {
  if (idx == 0) return 8;   // s0
  if (idx == 1) return 9;   // s1
  return 18 + (idx - 2);    // s2..s11 (idx 2..11 -> x18..x27)
}

@unsafe
function recordUseRv(
  valStart: ptr<i32>,
  valEnd: ptr<i32>,
  valUseCnt: ptr<i32>,
  valCount: i32,
  v: i32,
  pos: i32
): void {
  if (v < 0 || v >= valCount) return;
  valUseCnt[v] += 1;
  if (valStart[v] < 0 || pos < valStart[v]) valStart[v] = pos;
  if (pos > valEnd[v]) valEnd[v] = pos;
}

@unsafe
function recordDefRv(
  valStart: ptr<i32>,
  valEnd: ptr<i32>,
  valCount: i32,
  v: i32,
  pos: i32,
  minEnd: i32
): void {
  if (v < 0 || v >= valCount) return;
  if (valStart[v] < 0 || pos < valStart[v]) valStart[v] = pos;
  if (minEnd > valEnd[v]) valEnd[v] = minEnd;
}

@unsafe
function assignSpillSlotRv(ra: Rv32RegAlloc, v: i32): void {
  let slot: i32 = ra.spillSlotCount;
  ra.spillSlotCount = slot + 1;
  ra.valLocPtr[v] = -(slot + 1);
}

@unsafe
function intervalLessRv(a: i32, b: i32, valStart: ptr<i32>, isParamVal: ptr<i32>): bool {
  let sa: i32 = valStart[a];
  let sb: i32 = valStart[b];
  if (sa != sb) return sa < sb;
  let pa: i32 = isParamVal[a];
  let pb: i32 = isParamVal[b];
  if (pa != pb) return pa > pb;
  return a < b;
}

@unsafe
function siftDownRv(order: ptr<i32>, root: i32, len: i32, valStart: ptr<i32>, isParamVal: ptr<i32>): void {
  let cur: i32 = root;
  while (true) {
    let left: i32 = cur * 2 + 1;
    if (left >= len) break;
    let largest: i32 = cur;
    if (intervalLessRv(order[largest], order[left], valStart, isParamVal)) largest = left;
    let right: i32 = left + 1;
    if (right < len && intervalLessRv(order[largest], order[right], valStart, isParamVal)) largest = right;
    if (largest == cur) break;
    let tmp: i32 = order[cur];
    order[cur] = order[largest];
    order[largest] = tmp;
    cur = largest;
  }
}

@unsafe
function sortIntervalsRv(order: ptr<i32>, len: i32, valStart: ptr<i32>, isParamVal: ptr<i32>): void {
  if (len <= 1) return;
  let i: i32 = (len >> 1) - 1;
  while (i >= 0) {
    siftDownRv(order, i, len, valStart, isParamVal);
    i -= 1;
  }
  let end: i32 = len - 1;
  while (end > 0) {
    let tmp: i32 = order[0];
    order[0] = order[end];
    order[end] = tmp;
    siftDownRv(order, 0, end, valStart, isParamVal);
    end -= 1;
  }
}

@unsafe
function expireActiveRv(
  activeList: ptr<i32>,
  activeCntPtr: ptr<i32>,
  gprOwner: ptr<i32>,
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
      if (reg >= 0 && reg < 32) gprOwner[reg] = -1;
      cnt -= 1;
      activeList[i] = activeList[cnt];
    } else {
      i += 1;
    }
  }
  activeCntPtr[0] = cnt;
}

@unsafe
function allocGprRv32(
  ra: Rv32RegAlloc,
  v: i32,
  curEnd: i32,
  cross: bool,
  hint: i32,
  valEnd: ptr<i32>,
  gprOwner: ptr<i32>,
  activeGpr: ptr<i32>,
  activeCntPtr: ptr<i32>
): void {
  let chosen: i32 = -1;

  // 1. Pre-coloring hint if legal and free
  if (isRv32Allocatable(hint) && gprOwner[hint] < 0) {
    if (!cross || isRv32CalleeSaved(hint)) {
      chosen = hint;
    }
  }

  // 2. Caller-saved pool (when interval does not cross any call)
  if (chosen < 0 && !cross) {
    for (let i: i32 = 0; i < 13; i++) {
      let r: i32 = callerGprAt(i);
      if (gprOwner[r] < 0) {
        chosen = r;
        break;
      }
    }
  }

  // 3. Callee-saved pool (for call-crossing intervals or caller-pool spill avoidance)
  if (chosen < 0) {
    for (let i: i32 = 0; i < 12; i++) {
      let r: i32 = calleeGprAt(i);
      if (gprOwner[r] < 0) {
        chosen = r;
        break;
      }
    }
  }

  if (chosen >= 0) {
    ra.valLocPtr[v] = chosen;
    gprOwner[chosen] = v;
    let cnt: i32 = activeCntPtr[0];
    activeGpr[cnt] = v;
    activeCntPtr[0] = cnt + 1;
    return;
  }

  // 4. Spill farthest-ending eligible active interval if > curEnd, else spill v
  let cnt: i32 = activeCntPtr[0];
  let bestIdx: i32 = -1;
  let bestEnd: i32 = curEnd;
  for (let i: i32 = 0; i < cnt; i++) {
    let cand: i32 = activeGpr[i];
    let candReg: i32 = ra.valLocPtr[cand];
    if (cross && !isRv32CalleeSaved(candReg)) continue;
    if (valEnd[cand] > bestEnd) {
      bestEnd = valEnd[cand];
      bestIdx = i;
    }
  }

  if (bestIdx >= 0) {
    let spillVal: i32 = activeGpr[bestIdx];
    let freedReg: i32 = ra.valLocPtr[spillVal];
    assignSpillSlotRv(ra, spillVal);
    ra.valLocPtr[v] = freedReg;
    gprOwner[freedReg] = v;
    activeGpr[bestIdx] = v;
  } else {
    assignSpillSlotRv(ra, v);
  }
}

@unsafe
function rv32RegAlloc(fnPtr: usize): usize {
  let f: SsaFunc = changetype<SsaFunc>(fnPtr);
  let raPtr: usize = alloc(sizeof(Rv32RegAlloc));
  let ra: Rv32RegAlloc = changetype<Rv32RegAlloc>(raPtr);
  ra.usedCalleeSavedMask = 0;
  ra.spillSlotCount = 0;
  ra.hasCalls = 0;
  ra.maxOutStackArgs = 0;

  let valCount: i32 = f.valCount;
  let valAllocCount: i32 = valCount > 0 ? valCount : 1;
  ra.valLocPtr = alloc(valAllocCount * 4) as ptr<i32>;
  ra.valUseCountPtr = alloc(valAllocCount * 4) as ptr<i32>;
  for (let v: i32 = 0; v < valAllocCount; v++) {
    ra.valLocPtr[v] = -1;
    ra.valUseCountPtr[v] = 0;
  }

  if (f.rpoCount <= 0) {
    ssaComputeRpoAndPreds(fnPtr);
    ssaComputeDomTree(fnPtr);
  } else if (f.idomPtr[0] < 0) {
    ssaComputeDomTree(fnPtr);
  }
  if (f.rpoCount <= 0 || valCount <= 0) return raPtr;

  let nBlocks: i32 = f.blockCount;
  let blkStartPos: ptr<i32> = alloc(nBlocks * 4) as ptr<i32>;
  let blkEndPos: ptr<i32> = alloc(nBlocks * 4) as ptr<i32>;
  for (let b: i32 = 0; b < nBlocks; b++) {
    blkStartPos[b] = -1;
    blkEndPos[b] = -1;
  }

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

  let callCap: i32 = f.instCount > 0 ? f.instCount : 1;
  let callPos: ptr<i32> = alloc(callCap * 4) as ptr<i32>;
  let callCount: i32 = 0;
  let curPos: i32 = 0;

  // Step 1: Linearize RPO blocks and collect live intervals + hints + use counts
  for (let ri: i32 = 0; ri < f.rpoCount; ri++) {
    let bId: i32 = f.rpoPtr[ri];
    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));
    let bStart: i32 = curPos;
    blkStartPos[bId] = bStart;

    for (let pi: i32 = 0; pi < blk.paramCount; pi++) {
      let pv: i32 = f.blockParamsPtr[blk.paramStart + pi];
      if (pv >= 0 && pv < valCount) {
        recordDefRv(valStart, valEnd, valCount, pv, bStart, bStart + 1);
        isParamVal[pv] = 1;
      }
    }

    let iid: i32 = blk.firstInst;
    while (iid >= 0) {
      let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, iid));
      let nextIid: i32 = inst.nextInst;
      if (inst.op != OP_NOP && (inst.flags & IF_DEAD) == 0) {
        let pos: i32 = curPos;
        if (inst.op == OP_PARAM) {
          let dst: i32 = inst.dstVal;
          recordDefRv(valStart, valEnd, valCount, dst, bStart, bStart + 1);
          if (dst >= 0 && dst < valCount) {
            isParamVal[dst] = 1;
            if (inst.aux >= 0 && inst.aux < 8) {
              hintReg[dst] = RV_A0 + inst.aux;
            }
          }
        } else if (inst.op == OP_BLK_PARAM) {
          let dst: i32 = inst.dstVal;
          recordDefRv(valStart, valEnd, valCount, dst, bStart, bStart + 1);
          if (dst >= 0 && dst < valCount) isParamVal[dst] = 1;
        } else {
          if (inst.op == OP_CALL) {
            callPos[callCount] = pos;
            callCount += 1;
            let argc: i32 = inst.arg1;
            if (argc > 8 && argc - 8 > ra.maxOutStackArgs) {
              ra.maxOutStackArgs = argc - 8;
            }
            for (let ai: i32 = 0; ai < argc; ai++) {
              recordUseRv(valStart, valEnd, ra.valUseCountPtr, valCount, f.callArgsPtr[inst.arg0 + ai], pos);
            }
          } else {
            recordUseRv(valStart, valEnd, ra.valUseCountPtr, valCount, inst.arg0, pos);
            recordUseRv(valStart, valEnd, ra.valUseCountPtr, valCount, inst.arg1, pos);
            recordUseRv(valStart, valEnd, ra.valUseCountPtr, valCount, inst.arg2, pos);
          }
          if (inst.dstVal >= 0 && inst.dstVal < valCount && !(inst.op == OP_CALL && inst.ty == TY_VOID)) {
            recordDefRv(valStart, valEnd, valCount, inst.dstVal, pos, pos);
            if (inst.op == OP_CALL && hintReg[inst.dstVal] < 0) {
              hintReg[inst.dstVal] = RV_A0;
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
      recordUseRv(valStart, valEnd, ra.valUseCountPtr, valCount, blk.condVal, termPos);
      for (let i: i32 = 0; i < blk.jmpArg0Count; i++) {
        recordUseRv(valStart, valEnd, ra.valUseCountPtr, valCount, f.jmpArgsPtr[blk.jmpArg0Start + i], termPos);
      }
      for (let i: i32 = 0; i < blk.jmpArg1Count; i++) {
        recordUseRv(valStart, valEnd, ra.valUseCountPtr, valCount, f.jmpArgsPtr[blk.jmpArg1Start + i], termPos);
      }
    } else if (blk.termOp == TERM_JMP) {
      for (let i: i32 = 0; i < blk.jmpArg0Count; i++) {
        recordUseRv(valStart, valEnd, ra.valUseCountPtr, valCount, f.jmpArgsPtr[blk.jmpArg0Start + i], termPos);
      }
    } else if (blk.termOp == TERM_RET) {
      if (blk.retVal >= 0 && blk.retVal < valCount) {
        recordUseRv(valStart, valEnd, ra.valUseCountPtr, valCount, blk.retVal, termPos);
        if (hintReg[blk.retVal] < 0) hintReg[blk.retVal] = RV_A0;
      }
    }
    curPos += 2;
  }

  ra.hasCalls = callCount > 0 ? 1 : 0;

  // Step 2: Extend live intervals across loop bodies for backedges u -> h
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
      if (inLoop[b] != 0 && blkEndPos[b] > loopEndPos) loopEndPos = blkEndPos[b];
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

  // Step 3: Mark values whose [start, end] strictly spans any OP_CALL position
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

  // Step 4: Sort live intervals and run RV32IM Linear Scan
  let order: ptr<i32> = alloc(valCount * 4) as ptr<i32>;
  let activeValCount: i32 = 0;
  for (let v: i32 = 0; v < valCount; v++) {
    if (valStart[v] >= 0) {
      order[activeValCount] = v;
      activeValCount += 1;
    }
  }
  sortIntervalsRv(order, activeValCount, valStart, isParamVal);

  let gprOwner: ptr<i32> = alloc(32 * 4) as ptr<i32>;
  let activeGpr: ptr<i32> = alloc(32 * 4) as ptr<i32>;
  let activeCntPtr: ptr<i32> = alloc(4) as ptr<i32>;
  for (let r: i32 = 0; r < 32; r++) gprOwner[r] = -1;
  activeCntPtr[0] = 0;

  for (let oi: i32 = 0; oi < activeValCount; oi++) {
    let v: i32 = order[oi];
    let curStart: i32 = valStart[v];
    let curEnd: i32 = valEnd[v];
    expireActiveRv(activeGpr, activeCntPtr, gprOwner, ra.valLocPtr, valEnd, curStart);
    allocGprRv32(ra, v, curEnd, crossesCall[v] != 0, hintReg[v], valEnd, gprOwner, activeGpr, activeCntPtr);
  }

  // Step 5: Compute exact used callee-saved mask
  let calleeMask: i32 = 0;
  for (let v: i32 = 0; v < valCount; v++) {
    let loc: i32 = ra.valLocPtr[v];
    if (loc >= 0 && isRv32CalleeSaved(loc)) {
      calleeMask = calleeMask | (1 << loc);
    }
  }
  ra.usedCalleeSavedMask = calleeMask;

  return raPtr;
}

// ---------- Value Location & Move Helpers ----------

@unsafe
function valLoc(ctx: RvEmitCtx, v: i32): i32 {
  if (v < 0 || v >= ctx.f.valCount) return -1;
  let loc: i32 = ctx.ra.valLocPtr[v];
  if (loc >= 0) return loc & 31;
  let slot: i32 = -(loc + 1);
  if (slot >= 0 && slot < ctx.ra.spillSlotCount) return LOC_SPILL_BASE + slot;
  return -1;
}

@unsafe
function isGprLoc(loc: i32): bool {
  return loc >= 0 && loc < 32;
}

@unsafe
function isSpillLoc(loc: i32): bool {
  return loc >= LOC_SPILL_BASE;
}

@unsafe
function spillOff(ctx: RvEmitCtx, loc: i32): i32 {
  return ctx.spillBase + (loc - LOC_SPILL_BASE) * 4;
}

@unsafe
function emitLocMove(ctx: RvEmitCtx, dstLoc: i32, srcLoc: i32): void {
  if (dstLoc < 0 || srcLoc < 0 || dstLoc == srcLoc) return;
  let b: usize = ctx.b;
  if (isGprLoc(dstLoc) && isGprLoc(srcLoc)) {
    emitMovRR(b, dstLoc, srcLoc);
  } else if (isGprLoc(dstLoc) && isSpillLoc(srcLoc)) {
    emitLoadSpOff(b, dstLoc, spillOff(ctx, srcLoc));
  } else if (isSpillLoc(dstLoc) && isGprLoc(srcLoc)) {
    emitStoreSpOff(b, spillOff(ctx, dstLoc), srcLoc);
  } else if (isSpillLoc(dstLoc) && isSpillLoc(srcLoc)) {
    // Use t6 so t5 cycle-breaker remains intact
    emitLoadSpOff(b, RV_T6, spillOff(ctx, srcLoc));
    emitStoreSpOff(b, spillOff(ctx, dstLoc), RV_T6);
  }
}

@unsafe
function loadValToGpr(ctx: RvEmitCtx, v: i32, scratchReg: i32): i32 {
  let loc: i32 = valLoc(ctx, v);
  if (loc < 0) return RV_ZERO;
  if (isGprLoc(loc)) return loc;
  emitLoadSpOff(ctx.b, scratchReg, spillOff(ctx, loc));
  return scratchReg;
}

@unsafe
function isConstI32Val(f: SsaFunc, v: i32): bool {
  if (v < 0 || v >= f.valCount) return false;
  if ((f.valFlagsPtr[v] & VF_CONST) == 0) return false;
  let ty: i32 = f.valTypePtr[v];
  return !isUnsupportedRv32Type(ty);
}

// ---------- Parallel Copy Resolver (handles permutations & cycles) ----------

@unsafe
function ensurePcCap(ctx: RvEmitCtx, need: i32): void {
  if (need <= ctx.pcCap) return;
  let nc: i32 = ctx.pcCap * 2;
  while (nc < need) nc *= 2;
  ctx.pcDst = alloc(nc * 4) as ptr<i32>;
  ctx.pcSrc = alloc(nc * 4) as ptr<i32>;
  ctx.pcCap = nc;
}

@unsafe
function emitParallelCopies(ctx: RvEmitCtx, count: i32): void {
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

  let activeBreaker: i32 = -1;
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
        // Prefer consuming active cycle-breaker (t5) first so t5 is freed immediately
        if (activeBreaker >= 0 && ctx.pcSrc[i] == activeBreaker) break;
      }
    }

    if (readyIdx >= 0) {
      if (ctx.pcSrc[readyIdx] == activeBreaker) {
        // Check if any other entry still reads activeBreaker
        let stillUsed: bool = false;
        for (let j: i32 = 0; j < rem; j++) {
          if (j != readyIdx && ctx.pcSrc[j] == activeBreaker) {
            stillUsed = true;
            break;
          }
        }
        if (!stillUsed) activeBreaker = -1;
      }
      emitLocMove(ctx, ctx.pcDst[readyIdx], ctx.pcSrc[readyIdx]);
      rem -= 1;
      if (readyIdx < rem) {
        ctx.pcDst[readyIdx] = ctx.pcDst[rem];
        ctx.pcSrc[readyIdx] = ctx.pcSrc[rem];
      }
    } else {
      // Break cycle using RV_T5
      let origSrc: i32 = ctx.pcSrc[0];
      emitLocMove(ctx, RV_T5, origSrc);
      activeBreaker = RV_T5;
      for (let j: i32 = 0; j < rem; j++) {
        if (ctx.pcSrc[j] == origSrc) ctx.pcSrc[j] = RV_T5;
      }
    }
  }
}

@unsafe
function edgeHasNonTrivialCopy(ctx: RvEmitCtx, targetBlkId: i32, argStart: i32, argCount: i32): bool {
  if (argCount <= 0 || targetBlkId < 0) return false;
  let f: SsaFunc = ctx.f;
  let tblk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, targetBlkId));
  let n: i32 = argCount < tblk.paramCount ? argCount : tblk.paramCount;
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
function emitEdgeCopies(ctx: RvEmitCtx, targetBlkId: i32, argStart: i32, argCount: i32): void {
  if (argCount <= 0 || targetBlkId < 0) return;
  let f: SsaFunc = ctx.f;
  let tblk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, targetBlkId));
  let n: i32 = argCount < tblk.paramCount ? argCount : tblk.paramCount;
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

// ---------- Jump Patching ----------

@unsafe
function addBlkPatch(ctx: RvEmitCtx, patchOff: i32, targetBlk: i32, kind: i32): void {
  if (ctx.jmpPatchCount >= ctx.jmpPatchCap) {
    let nc: i32 = ctx.jmpPatchCap * 2;
    let np: ptr<i32> = alloc(nc * 4) as ptr<i32>;
    let nt: ptr<i32> = alloc(nc * 4) as ptr<i32>;
    let nk: ptr<i32> = alloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < ctx.jmpPatchCount; i++) {
      np[i] = ctx.jmpPatches[i];
      nt[i] = ctx.jmpTargets[i];
      nk[i] = ctx.jmpKinds[i];
    }
    ctx.jmpPatches = np;
    ctx.jmpTargets = nt;
    ctx.jmpKinds = nk;
    ctx.jmpPatchCap = nc;
  }
  let idx: i32 = ctx.jmpPatchCount;
  ctx.jmpPatches[idx] = patchOff;
  ctx.jmpTargets[idx] = targetBlk;
  ctx.jmpKinds[idx] = kind;
  ctx.jmpPatchCount = idx + 1;
}

@unsafe
function emitJmpBlk(ctx: RvEmitCtx, targetBlk: i32): void {
  let pOff: i32 = rLen(ctx.b);
  rU32(ctx.b, rvJWord(RV_ZERO, 0)); // jal zero, 0
  addBlkPatch(ctx, pOff, targetBlk, PATCH_J);
}

// ---------- Prologue & Epilogue ----------

@unsafe
function emitPrologue(ctx: RvEmitCtx): void {
  if (ctx.hasFrame == 0) return;
  let b: usize = ctx.b;
  if (fitsImm12(-ctx.frameSize)) {
    rU32(b, rvI(-ctx.frameSize, RV_SP, 0, RV_SP, 0x13)); // addi sp, sp, -frameSize
  } else {
    emitMovImm32(b, RV_T5, -ctx.frameSize);
    rU32(b, rvR(0, RV_T5, RV_SP, 0, RV_SP)); // add sp, sp, t5
  }
  for (let i: i32 = 0; i < ctx.savedCount; i++) {
    emitStoreSpOff(b, ctx.saveBase + i * 4, ctx.savedRegs[i]);
  }
  if (ctx.saveRa != 0) {
    emitStoreSpOff(b, ctx.saveBase + ctx.savedCount * 4, RV_RA);
  }
}

@unsafe
function emitEpilogue(ctx: RvEmitCtx): void {
  let b: usize = ctx.b;
  if (ctx.hasFrame == 0) {
    rU32(b, rvI(0, RV_RA, 0, RV_ZERO, 0x67)); // jalr zero, ra, 0
    return;
  }
  if (ctx.saveRa != 0) {
    emitLoadSpOff(b, RV_RA, ctx.saveBase + ctx.savedCount * 4);
  }
  for (let i: i32 = 0; i < ctx.savedCount; i++) {
    emitLoadSpOff(b, ctx.savedRegs[i], ctx.saveBase + i * 4);
  }
  if (fitsImm12(ctx.frameSize)) {
    rU32(b, rvI(ctx.frameSize, RV_SP, 0, RV_SP, 0x13)); // addi sp, sp, frameSize
  } else {
    emitMovImm32(b, RV_T5, ctx.frameSize);
    rU32(b, rvR(0, RV_T5, RV_SP, 0, RV_SP)); // add sp, sp, t5
  }
  rU32(b, rvI(0, RV_RA, 0, RV_ZERO, 0x67)); // jalr zero, ra, 0
}

// ---------- Memory Address Resolution ----------

@unsafe
function resolveMemAddr(ctx: RvEmitCtx, baseVal: i32, idxVal: i32, scale: i32, disp64: i64, out: RvMemAddr): void {
  let b: usize = ctx.b;
  let disp: i32 = disp64 as i32;
  let effScale: i32 = scale > 0 ? scale : 1;

  if (idxVal < 0) {
    let baseReg: i32 = loadValToGpr(ctx, baseVal, RV_T5);
    if (fitsImm12(disp)) {
      out.base = baseReg;
      out.off = disp;
      return;
    }
    emitMovImm32(b, RV_T6, disp);
    rU32(b, rvR(0, RV_T6, baseReg, 0, RV_T5)); // add t5, baseReg, t6
    out.base = RV_T5;
    out.off = 0;
    return;
  }

  let idxReg: i32 = loadValToGpr(ctx, idxVal, RV_T6);
  let scaledIdxReg: i32 = idxReg;
  if (effScale > 1) {
    if (effScale == 2) {
      rU32(b, rvI(1, idxReg, 1, RV_T6, 0x13)); // slli t6, idxReg, 1
    } else if (effScale == 4) {
      rU32(b, rvI(2, idxReg, 1, RV_T6, 0x13)); // slli t6, idxReg, 2
    } else if (effScale == 8) {
      rU32(b, rvI(3, idxReg, 1, RV_T6, 0x13)); // slli t6, idxReg, 3
    } else if (effScale == 16) {
      rU32(b, rvI(4, idxReg, 1, RV_T6, 0x13)); // slli t6, idxReg, 4
    } else {
      emitMovImm32(b, RV_T5, effScale);
      rU32(b, rvR(1, RV_T5, idxReg, 0, RV_T6)); // mul t6, idxReg, t5
    }
    scaledIdxReg = RV_T6;
  }

  let baseReg: i32 = loadValToGpr(ctx, baseVal, RV_T5);
  rU32(b, rvR(0, scaledIdxReg, baseReg, 0, RV_T5)); // add t5, baseReg, scaledIdxReg

  if (fitsImm12(disp)) {
    out.base = RV_T5;
    out.off = disp;
  } else {
    emitMovImm32(b, RV_T6, disp);
    rU32(b, rvR(0, RV_T6, RV_T5, 0, RV_T5)); // add t5, t5, t6
    out.base = RV_T5;
    out.off = 0;
  }
}

// ---------- Comparison Helpers (Signed vs Unsigned) ----------

@unsafe
function isUnsignedValueTy(ty: i32): bool {
  return ty == TY_U32 || ty == TY_U16 || ty == TY_U8 || ty == TY_USIZE || isPtrType(ty);
}

@unsafe
function isNonNegConst(f: SsaFunc, v: i32): bool {
  if (!isConstI32Val(f, v)) return false;
  return (f.valConstPtr[v] as i32) >= 0;
}

@unsafe
function isCmpUnsigned(f: SsaFunc, inst: SsaInst): bool {
  let t0: i32 = (inst.arg0 >= 0 && inst.arg0 < f.valCount) ? f.valTypePtr[inst.arg0] : TY_I32;
  let t1: i32 = (inst.arg1 >= 0 && inst.arg1 < f.valCount) ? f.valTypePtr[inst.arg1] : TY_I32;
  if (isUnsignedValueTy(t0) && (isUnsignedValueTy(t1) || isNonNegConst(f, inst.arg1))) return true;
  if (isUnsignedValueTy(t1) && (isUnsignedValueTy(t0) || isNonNegConst(f, inst.arg0))) return true;
  return false;
}

// ---------- Instruction Emitters ----------

@unsafe
function emitBinaryAlu(ctx: RvEmitCtx, inst: SsaInst): void {
  let f: SsaFunc = ctx.f;
  let b: usize = ctx.b;
  let op: i32 = inst.op;
  let dstLoc: i32 = valLoc(ctx, inst.dstVal);
  if (dstLoc < 0) return;

  let rd: i32 = isGprLoc(dstLoc) ? dstLoc : RV_T5;
  let isComm: bool = op == OP_ADD || op == OP_AND || op == OP_OR || op == OP_XOR;
  let funct3: i32 = 0;
  if (op == OP_AND) funct3 = 7;
  else if (op == OP_OR) funct3 = 6;
  else if (op == OP_XOR) funct3 = 4;

  // Immediate folding (imm12)
  if (isConstI32Val(f, inst.arg1)) {
    let imm: i32 = f.valConstPtr[inst.arg1] as i32;
    let effImm: i32 = op == OP_SUB ? -imm : imm;
    if ((op != OP_SUB || imm != -2147483648) && fitsImm12(effImm)) {
      let rs1: i32 = loadValToGpr(ctx, inst.arg0, RV_T5);
      if ((op == OP_ADD || op == OP_SUB) && effImm == 0) {
        if (rd != rs1) emitMovRR(b, rd, rs1);
      } else {
        rU32(b, rvI(effImm, rs1, funct3, rd, 0x13)); // addi/andi/ori/xori
      }
      if (isSpillLoc(dstLoc)) emitStoreSpOff(b, spillOff(ctx, dstLoc), RV_T5);
      return;
    }
  }
  if (isComm && isConstI32Val(f, inst.arg0)) {
    let imm: i32 = f.valConstPtr[inst.arg0] as i32;
    if (fitsImm12(imm)) {
      let rs1: i32 = loadValToGpr(ctx, inst.arg1, RV_T5);
      if (op == OP_ADD && imm == 0) {
        if (rd != rs1) emitMovRR(b, rd, rs1);
      } else {
        rU32(b, rvI(imm, rs1, funct3, rd, 0x13));
      }
      if (isSpillLoc(dstLoc)) emitStoreSpOff(b, spillOff(ctx, dstLoc), RV_T5);
      return;
    }
  }

  let rs1: i32 = loadValToGpr(ctx, inst.arg0, RV_T5);
  let rs2: i32 = loadValToGpr(ctx, inst.arg1, RV_T6);
  let funct7: i32 = op == OP_SUB ? 0x20 : 0x00;
  rU32(b, rvR(funct7, rs2, rs1, funct3, rd));
  if (isSpillLoc(dstLoc)) emitStoreSpOff(b, spillOff(ctx, dstLoc), RV_T5);
}

@unsafe
function emitMulDivRemInst(ctx: RvEmitCtx, inst: SsaInst): void {
  let b: usize = ctx.b;
  let dstLoc: i32 = valLoc(ctx, inst.dstVal);
  if (dstLoc < 0) return;

  let rd: i32 = isGprLoc(dstLoc) ? dstLoc : RV_T5;
  let rs1: i32 = loadValToGpr(ctx, inst.arg0, RV_T5);
  let rs2: i32 = loadValToGpr(ctx, inst.arg1, RV_T6);
  let funct3: i32 = 0; // OP_MUL
  if (inst.op == OP_SDIV) funct3 = 4;
  else if (inst.op == OP_SREM) funct3 = 6;
  rU32(b, rvR(1, rs2, rs1, funct3, rd)); // mul/div/rem
  if (isSpillLoc(dstLoc)) emitStoreSpOff(b, spillOff(ctx, dstLoc), RV_T5);
}

@unsafe
function emitShiftInst(ctx: RvEmitCtx, inst: SsaInst): void {
  let f: SsaFunc = ctx.f;
  let b: usize = ctx.b;
  let dstLoc: i32 = valLoc(ctx, inst.dstVal);
  if (dstLoc < 0) return;

  let rd: i32 = isGprLoc(dstLoc) ? dstLoc : RV_T5;
  let isAshr: bool = inst.op == OP_ASHR;
  let rs1: i32 = loadValToGpr(ctx, inst.arg0, RV_T5);

  if (isConstI32Val(f, inst.arg1)) {
    let sh: i32 = (f.valConstPtr[inst.arg1] as i32) & 31;
    if (sh == 0) {
      if (rd != rs1) emitMovRR(b, rd, rs1);
    } else if (isAshr) {
      rU32(b, rvI(0x400 | sh, rs1, 5, rd, 0x13)); // srai
    } else {
      rU32(b, rvI(sh, rs1, 1, rd, 0x13)); // slli
    }
    if (isSpillLoc(dstLoc)) emitStoreSpOff(b, spillOff(ctx, dstLoc), RV_T5);
    return;
  }

  let rs2: i32 = loadValToGpr(ctx, inst.arg1, RV_T6);
  rU32(b, rvR(isAshr ? 0x20 : 0x00, rs2, rs1, isAshr ? 5 : 1, rd)); // sra / sll
  if (isSpillLoc(dstLoc)) emitStoreSpOff(b, spillOff(ctx, dstLoc), RV_T5);
}

@unsafe
function emitCmpMaterialize(ctx: RvEmitCtx, inst: SsaInst): void {
  let f: SsaFunc = ctx.f;
  let b: usize = ctx.b;
  let dstLoc: i32 = valLoc(ctx, inst.dstVal);
  if (dstLoc < 0) return;

  let rd: i32 = isGprLoc(dstLoc) ? dstLoc : RV_T5;
  let cc: i32 = inst.aux;
  let uns: bool = isCmpUnsigned(f, inst);
  let sltF3: i32 = uns ? 3 : 2; // sltu/sltiu vs slt/slti

  if (cc == CC_EQ || cc == CC_NE) {
    let rs1: i32 = loadValToGpr(ctx, inst.arg0, RV_T5);
    let tmpDst: i32 = rd;
    if (isConstI32Val(f, inst.arg1)) {
      let c: i32 = f.valConstPtr[inst.arg1] as i32;
      if (c == 0) {
        tmpDst = rs1;
      } else if (c != -2147483648 && fitsImm12(-c)) {
        rU32(b, rvI(-c, rs1, 0, rd, 0x13)); // addi rd, rs1, -c
      } else {
        emitMovImm32(b, RV_T6, c);
        rU32(b, rvR(0, RV_T6, rs1, 4, rd)); // xor rd, rs1, t6
      }
    } else {
      let rs2: i32 = loadValToGpr(ctx, inst.arg1, RV_T6);
      rU32(b, rvR(0, rs2, rs1, 4, rd)); // xor rd, rs1, rs2
    }
    if (cc == CC_EQ) rU32(b, rvI(1, tmpDst, 3, rd, 0x13)); // sltiu rd, tmpDst, 1
    else rU32(b, rvR(0, tmpDst, RV_ZERO, 3, rd)); // sltu rd, zero, tmpDst
    if (isSpillLoc(dstLoc)) emitStoreSpOff(b, spillOff(ctx, dstLoc), RV_T5);
    return;
  }

  // CC_LT, CC_GE, CC_GT, CC_LE
  let swap: bool = cc == CC_GT || cc == CC_LE;
  let invert: bool = cc == CC_GE || cc == CC_LE;
  let lhsVal: i32 = swap ? inst.arg1 : inst.arg0;
  let rhsVal: i32 = swap ? inst.arg0 : inst.arg1;

  let rs1: i32 = loadValToGpr(ctx, lhsVal, RV_T5);
  if (isConstI32Val(f, rhsVal)) {
    let c: i32 = f.valConstPtr[rhsVal] as i32;
    if (fitsImm12(c)) {
      rU32(b, rvI(c, rs1, sltF3, rd, 0x13)); // slti / sltiu rd, rs1, c
    } else {
      emitMovImm32(b, RV_T6, c);
      rU32(b, rvR(0, RV_T6, rs1, sltF3, rd)); // slt / sltu rd, rs1, t6
    }
  } else {
    let rs2: i32 = loadValToGpr(ctx, rhsVal, RV_T6);
    rU32(b, rvR(0, rs2, rs1, sltF3, rd)); // slt / sltu rd, rs1, rs2
  }
  if (invert) rU32(b, rvI(1, rd, 4, rd, 0x13)); // xori rd, rd, 1
  if (isSpillLoc(dstLoc)) emitStoreSpOff(b, spillOff(ctx, dstLoc), RV_T5);
}

@unsafe
function emitSelectInst(ctx: RvEmitCtx, inst: SsaInst): void {
  let b: usize = ctx.b;
  let dstLoc: i32 = valLoc(ctx, inst.dstVal);
  if (dstLoc < 0) return;

  let locT: i32 = valLoc(ctx, inst.arg1);
  let locF: i32 = valLoc(ctx, inst.arg2);
  if (locT == locF && locT >= 0) {
    emitLocMove(ctx, dstLoc, locT);
    return;
  }

  let condReg: i32 = loadValToGpr(ctx, inst.arg0, RV_T5);
  let regDst: i32 = isGprLoc(dstLoc) ? dstLoc : RV_T5;

  let jElse: i32 = rLen(b);
  rU32(b, rvBWord(0, condReg, RV_ZERO, 0)); // beq condReg, zero, else
  emitLocMove(ctx, regDst, locT);
  let jEnd: i32 = rLen(b);
  rU32(b, rvJWord(RV_ZERO, 0));
  rPatchB(b, jElse, rLen(b));
  emitLocMove(ctx, regDst, locF);
  rPatchJ(b, jEnd, rLen(b));
  if (isSpillLoc(dstLoc)) emitStoreSpOff(b, spillOff(ctx, dstLoc), RV_T5);
}

@unsafe
function emitLoadInst(ctx: RvEmitCtx, inst: SsaInst, addr: RvMemAddr): void {
  let b: usize = ctx.b;
  let dstLoc: i32 = valLoc(ctx, inst.dstVal);
  if (dstLoc < 0) return;

  let auxTy: i32 = inst.aux & 65535;
  let memTy: i32 = auxTy != 0 ? auxTy : inst.ty;
  resolveMemAddr(ctx, inst.arg0, inst.arg1, (inst.aux >> 16) & 65535, inst.imm64, addr);

  let rd: i32 = isGprLoc(dstLoc) ? dstLoc : RV_T5;
  let funct3: i32 = 2; // lw
  if (memTy == TY_U8) funct3 = 4; // lbu
  else if (memTy == TY_I8) funct3 = 0; // lb
  else if (memTy == TY_U16) funct3 = 5; // lhu
  else if (memTy == TY_I16) funct3 = 1; // lh

  rU32(b, rvI(addr.off, addr.base, funct3, rd, 0x03));
  if (isSpillLoc(dstLoc)) emitStoreSpOff(b, spillOff(ctx, dstLoc), RV_T5);
}

@unsafe
function emitStoreInst(ctx: RvEmitCtx, inst: SsaInst, addr: RvMemAddr): void {
  let b: usize = ctx.b;
  let auxTy: i32 = inst.aux & 65535;
  let memTy: i32 = auxTy != 0 ? auxTy : inst.ty;
  let valL: i32 = valLoc(ctx, inst.arg2);
  if (valL < 0) return;

  resolveMemAddr(ctx, inst.arg0, inst.arg1, (inst.aux >> 16) & 65535, inst.imm64, addr);

  // If value is spilled, load into t6 (addr.base may be t5, never t6; emitLoadSpOff only uses t6)
  let rs: i32 = valL;
  if (isSpillLoc(valL)) {
    emitLoadSpOff(b, RV_T6, spillOff(ctx, valL));
    rs = RV_T6;
  }

  let funct3: i32 = 2; // sw
  if (memTy == TY_U8 || memTy == TY_I8) funct3 = 0; // sb
  else if (memTy == TY_U16 || memTy == TY_I16) funct3 = 1; // sh

  rU32(b, rvS(addr.off, rs, addr.base, funct3));
}

@unsafe
function emitCallInst(ctx: RvEmitCtx, inst: SsaInst): void {
  let f: SsaFunc = ctx.f;
  let b: usize = ctx.b;
  let st: RState = ctx.st;
  let argStart: i32 = inst.arg0;
  let argc: i32 = inst.arg1;
  let fnIdx: i32 = inst.aux;

  // 1. Store stack args (argc > 8) into pre-allocated [sp + (i - 8) * 4]
  if (argc > 8) {
    for (let si: i32 = 8; si < argc; si++) {
      let av: i32 = f.callArgsPtr[argStart + si];
      let rs: i32 = loadValToGpr(ctx, av, RV_T5);
      emitStoreSpOff(b, (si - 8) * 4, rs);
    }
  }

  // 2. Move register args (0..7) into a0..a7 via parallel-copy resolver
  let regArgs: i32 = argc < 8 ? argc : 8;
  if (regArgs > 0) {
    ensurePcCap(ctx, regArgs);
    let pcN: i32 = 0;
    for (let i: i32 = 0; i < regArgs; i++) {
      let av: i32 = f.callArgsPtr[argStart + i];
      let sLoc: i32 = valLoc(ctx, av);
      if (isGprLoc(sLoc)) {
        ctx.pcDst[pcN] = RV_A0 + i;
        ctx.pcSrc[pcN] = sLoc;
        pcN += 1;
      }
    }
    if (pcN > 0) emitParallelCopies(ctx, pcN);

    // Move spilled args into a0..a7 (safe: all GPR-resident sources already moved)
    for (let i: i32 = 0; i < regArgs; i++) {
      let av: i32 = f.callArgsPtr[argStart + i];
      let sLoc: i32 = valLoc(ctx, av);
      if (isSpillLoc(sLoc)) {
        emitLoadSpOff(b, RV_A0 + i, spillOff(ctx, sLoc));
      }
    }
  }

  // 3. Emit builtin ecall or direct jal call
  if (fnIdx == BUILTIN_HOST_PRINT) {
    // Linux RV32 SYS_write (64): a0=1 (stdout), a1=ptr (was a0), a2=len (was a1), a7=64
    rU32(b, rvI(0, RV_A1, 0, RV_A2, 0x13));   // mv a2, a1
    rU32(b, rvI(0, RV_A0, 0, RV_A1, 0x13));   // mv a1, a0
    rU32(b, rvI(1, RV_ZERO, 0, RV_A0, 0x13)); // li a0, 1
    rU32(b, rvI(64, RV_ZERO, 0, RV_A7, 0x13));// li a7, 64
    rU32(b, 0x00000073);                     // ecall
    return;
  }
  if (fnIdx == BUILTIN_HOST_EXIT) {
    // Linux RV32 SYS_exit (93): a0=code, a7=93
    rU32(b, rvI(93, RV_ZERO, 0, RV_A7, 0x13));// li a7, 93
    rU32(b, 0x00000073);                     // ecall
    return;
  }

  let callPatch: i32 = rLen(b);
  rU32(b, rvJWord(RV_RA, 0)); // jal ra, 0
  st.callFixups = addRFixup(st.callFixups, callPatch, fnIdx);

  // 4. Move return value from a0 to dstVal
  if (inst.dstVal >= 0 && inst.ty != TY_VOID) {
    let dLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dLoc >= 0 && dLoc != RV_A0) {
      emitLocMove(ctx, dLoc, RV_A0);
    }
  }
}

@unsafe
function emitEntryParams(ctx: RvEmitCtx, firstInstId: i32): i32 {
  let f: SsaFunc = ctx.f;
  let cur: i32 = firstInstId;
  let paramCount: i32 = 0;

  while (cur >= 0) {
    let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, cur));
    if (inst.op != OP_PARAM) break;
    paramCount += 1;
    cur = inst.nextInst;
  }
  if (paramCount <= 0) return cur;

  ensurePcCap(ctx, paramCount);
  let pcN: i32 = 0;

  // Step 1: Store spilled params from a0..a7 before parallel copies clobber a0..a7
  let pCur: i32 = firstInstId;
  while (pCur != cur) {
    let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, pCur));
    if ((inst.flags & IF_DEAD) == 0) {
      let pi: i32 = inst.aux;
      let dLoc: i32 = valLoc(ctx, inst.dstVal);
      if (dLoc >= 0 && pi >= 0 && pi < 8) {
        let srcGpr: i32 = RV_A0 + pi;
        if (isGprLoc(dLoc)) {
          ctx.pcDst[pcN] = dLoc;
          ctx.pcSrc[pcN] = srcGpr;
          pcN += 1;
        } else {
          emitStoreSpOff(ctx.b, spillOff(ctx, dLoc), srcGpr);
        }
      }
    }
    pCur = inst.nextInst;
  }

  // Step 2: Move GPR-resident params via parallel-copy resolver
  if (pcN > 0) emitParallelCopies(ctx, pcN);

  // Step 3: Load stack params (pi >= 8) from caller frame [sp + frameSize + (pi - 8) * 4]
  pCur = firstInstId;
  while (pCur != cur) {
    let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, pCur));
    if ((inst.flags & IF_DEAD) == 0) {
      let pi: i32 = inst.aux;
      let dLoc: i32 = valLoc(ctx, inst.dstVal);
      if (dLoc >= 0 && pi >= 8) {
        let inOff: i32 = ctx.frameSize + (pi - 8) * 4;
        if (isGprLoc(dLoc)) {
          emitLoadSpOff(ctx.b, dLoc, inOff);
        } else if (isSpillLoc(dLoc)) {
          emitLoadSpOff(ctx.b, RV_T5, inOff);
          emitStoreSpOff(ctx.b, spillOff(ctx, dLoc), RV_T5);
        }
      }
    }
    pCur = inst.nextInst;
  }

  return cur;
}

@unsafe
function emitSsaInst(ctx: RvEmitCtx, inst: SsaInst, addr: RvMemAddr): void {
  if ((inst.flags & IF_DEAD) != 0) return;
  let op: i32 = inst.op;
  let b: usize = ctx.b;

  if (op == OP_NOP || op == OP_BLK_PARAM || op == OP_PARAM) return;

  if (op == OP_CONST_I64) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let imm32: i32 = inst.imm64 as i32;
    if (isGprLoc(dstLoc)) {
      emitMovImm32(b, dstLoc, imm32);
    } else {
      emitMovImm32(b, RV_T5, imm32);
      emitStoreSpOff(b, spillOff(ctx, dstLoc), RV_T5);
    }
    return;
  }

  if (op == OP_STR_ADDR) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let regDst: i32 = isGprLoc(dstLoc) ? dstLoc : RV_T5;
    let fixOff: i32 = rLen(b);
    rU32(b, rvU(0, regDst, 0x17)); // auipc regDst, 0
    rU32(b, rvI(0, regDst, 0, regDst, 0x13)); // addi regDst, regDst, 0
    ctx.st.strFixups = addRStrFixupLocal(ctx.st.strFixups, fixOff, inst.imm64 as usize, inst.aux);
    if (isSpillLoc(dstLoc)) emitStoreSpOff(b, spillOff(ctx, dstLoc), RV_T5);
    return;
  }

  if (op == OP_COPY) {
    emitLocMove(ctx, valLoc(ctx, inst.dstVal), valLoc(ctx, inst.arg0));
    return;
  }

  if (op == OP_ADD || op == OP_SUB || op == OP_AND || op == OP_OR || op == OP_XOR) {
    emitBinaryAlu(ctx, inst);
    return;
  }

  if (op == OP_MUL || op == OP_SDIV || op == OP_SREM) {
    emitMulDivRemInst(ctx, inst);
    return;
  }

  if (op == OP_SHL || op == OP_ASHR) {
    emitShiftInst(ctx, inst);
    return;
  }

  if (op == OP_NEG || op == OP_NOT || op == OP_LNOT) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let rd: i32 = isGprLoc(dstLoc) ? dstLoc : RV_T5;
    let rs1: i32 = loadValToGpr(ctx, inst.arg0, RV_T5);
    if (op == OP_NEG) rU32(b, rvR(0x20, rs1, RV_ZERO, 0, rd)); // sub rd, zero, rs1
    else if (op == OP_NOT) rU32(b, rvI(-1, rs1, 4, rd, 0x13)); // xori rd, rs1, -1
    else rU32(b, rvI(1, rs1, 3, rd, 0x13)); // sltiu rd, rs1, 1
    if (isSpillLoc(dstLoc)) emitStoreSpOff(b, spillOff(ctx, dstLoc), RV_T5);
    return;
  }

  if (op == OP_SEXT) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let rd: i32 = isGprLoc(dstLoc) ? dstLoc : RV_T5;
    let rs1: i32 = loadValToGpr(ctx, inst.arg0, RV_T5);
    let srcTy: i32 = inst.aux;
    if (srcTy == TY_I8) {
      rU32(b, rvI(24, rs1, 1, rd, 0x13)); // slli rd, rs1, 24
      rU32(b, rvI(0x400 | 24, rd, 5, rd, 0x13)); // srai rd, rd, 24
    } else if (srcTy == TY_I16) {
      rU32(b, rvI(16, rs1, 1, rd, 0x13)); // slli rd, rs1, 16
      rU32(b, rvI(0x400 | 16, rd, 5, rd, 0x13)); // srai rd, rd, 16
    } else {
      if (rd != rs1) emitMovRR(b, rd, rs1);
    }
    if (isSpillLoc(dstLoc)) emitStoreSpOff(b, spillOff(ctx, dstLoc), RV_T5);
    return;
  }

  if (op == OP_CMP) {
    emitCmpMaterialize(ctx, inst);
    return;
  }

  if (op == OP_SELECT) {
    emitSelectInst(ctx, inst);
    return;
  }

  if (op == OP_LOAD) {
    emitLoadInst(ctx, inst, addr);
    return;
  }

  if (op == OP_STORE) {
    emitStoreInst(ctx, inst, addr);
    return;
  }

  if (op == OP_LOAD_GLOBAL) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let rd: i32 = isGprLoc(dstLoc) ? dstLoc : RV_T5;
    let pOff: i32 = rLen(b);
    rU32(b, rvU(0, RV_T6, 0x17)); // auipc t6, 0
    rU32(b, rvI(0, RV_T6, 0, RV_T6, 0x13)); // addi t6, t6, 0
    ctx.st.globalFixups = addRFixup(ctx.st.globalFixups, pOff, inst.aux);
    rU32(b, rvI(0, RV_T6, 2, rd, 0x03)); // lw rd, 0(t6)
    if (isSpillLoc(dstLoc)) emitStoreSpOff(b, spillOff(ctx, dstLoc), RV_T5);
    return;
  }

  if (op == OP_STORE_GLOBAL) {
    let rs: i32 = loadValToGpr(ctx, inst.arg0, RV_T5);
    let pOff: i32 = rLen(b);
    rU32(b, rvU(0, RV_T6, 0x17)); // auipc t6, 0
    rU32(b, rvI(0, RV_T6, 0, RV_T6, 0x13)); // addi t6, t6, 0
    ctx.st.globalFixups = addRFixup(ctx.st.globalFixups, pOff, inst.aux);
    rU32(b, rvS(0, rs, RV_T6, 2)); // sw rs, 0(t6)
    return;
  }

  if (op == OP_CALL) {
    emitCallInst(ctx, inst);
    return;
  }
}

// ---------- Terminator & Branch-Fusion Emitter ----------

@unsafe
function findFusedCmpInstId(ctx: RvEmitCtx, blk: SsaBlock): i32 {
  if (blk.termOp != TERM_BR || blk.condVal < 0) return -1;
  if (ctx.ra.valUseCountPtr[blk.condVal] != 1) return -1;

  // Only fuse if the defining OP_CMP is the last non-dead instruction in this block
  let iid: i32 = blk.lastInst;
  while (iid >= 0) {
    let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(ctx.f, iid));
    if (inst.op != OP_NOP && (inst.flags & IF_DEAD) == 0) {
      if (inst.op == OP_CMP && inst.dstVal == blk.condVal) return iid;
      return -1;
    }
    iid = inst.prevInst;
  }
  return -1;
}

@unsafe
function resolveCondBranchPair(
  ctx: RvEmitCtx,
  blk: SsaBlock,
  fusedCmpInstId: i32,
  branchOnTrue: bool,
  outRegs: ptr<i32>
): i32 {
  let f: SsaFunc = ctx.f;
  let b: usize = ctx.b;

  if (fusedCmpInstId < 0) {
    outRegs[0] = loadValToGpr(ctx, blk.condVal, RV_T5);
    outRegs[1] = RV_ZERO;
    return branchOnTrue ? 1 : 0; // bne / beq
  }

  let cmp: SsaInst = changetype<SsaInst>(ssaInstPtr(f, fusedCmpInstId));
  let cc: i32 = cmp.aux;
  let uns: bool = isCmpUnsigned(f, cmp);
  let swap: bool = cc == CC_GT || cc == CC_LE;
  let lhsVal: i32 = swap ? cmp.arg1 : cmp.arg0;
  let rhsVal: i32 = swap ? cmp.arg0 : cmp.arg1;

  let rs1: i32 = RV_ZERO;
  if (isConstI32Val(f, lhsVal)) {
    let c0: i32 = f.valConstPtr[lhsVal] as i32;
    if (c0 != 0) {
      emitMovImm32(b, RV_T5, c0);
      rs1 = RV_T5;
    }
  } else {
    rs1 = loadValToGpr(ctx, lhsVal, RV_T5);
  }

  let rs2: i32 = RV_ZERO;
  if (isConstI32Val(f, rhsVal)) {
    let c1: i32 = f.valConstPtr[rhsVal] as i32;
    if (c1 != 0) {
      emitMovImm32(b, RV_T6, c1);
      rs2 = RV_T6;
    }
  } else {
    rs2 = loadValToGpr(ctx, rhsVal, RV_T6);
  }

  outRegs[0] = rs1;
  outRegs[1] = rs2;

  if (cc == CC_EQ) return branchOnTrue ? 0 : 1; // beq / bne
  if (cc == CC_NE) return branchOnTrue ? 1 : 0; // bne / beq
  if (cc == CC_LT || cc == CC_GT) {
    if (branchOnTrue) return uns ? 6 : 4; // bltu / blt
    return uns ? 7 : 5; // bgeu / bge
  }
  // CC_GE or CC_LE (after swap for CC_LE)
  if (branchOnTrue) return uns ? 7 : 5; // bgeu / bge
  return uns ? 6 : 4; // bltu / blt
}

@unsafe
function emitBrToBlock(
  ctx: RvEmitCtx,
  blk: SsaBlock,
  fusedCmpInstId: i32,
  branchOnTrue: bool,
  targetBlk: i32,
  regsScratch: ptr<i32>
): void {
  let b: usize = ctx.b;
  let f3: i32 = resolveCondBranchPair(ctx, blk, fusedCmpInstId, branchOnTrue, regsScratch);
  let rs1: i32 = regsScratch[0];
  let rs2: i32 = regsScratch[1];

  if (ctx.isShortBranchFn != 0) {
    let pOff: i32 = rLen(b);
    rU32(b, rvBWord(f3, rs1, rs2, 0));
    addBlkPatch(ctx, pOff, targetBlk, PATCH_B);
    return;
  }

  // Long-range safe: b<inv> rs1, rs2, +8; jal zero, target
  let invF3: i32 = f3 ^ 1;
  rU32(b, rvBWord(invF3, rs1, rs2, 8));
  emitJmpBlk(ctx, targetBlk);
}

@unsafe
function emitTerminator(
  ctx: RvEmitCtx,
  blk: SsaBlock,
  nextBlkId: i32,
  fusedCmpInstId: i32,
  regsScratch: ptr<i32>
): void {
  let term: i32 = blk.termOp;
  let b: usize = ctx.b;

  if (term == TERM_JMP) {
    emitEdgeCopies(ctx, blk.succ0, blk.jmpArg0Start, blk.jmpArg0Count);
    if (blk.succ0 != nextBlkId) emitJmpBlk(ctx, blk.succ0);
    return;
  }

  if (term == TERM_BR) {
    let hasThenCopies: bool = edgeHasNonTrivialCopy(ctx, blk.succ0, blk.jmpArg0Start, blk.jmpArg0Count);
    let hasElseCopies: bool = edgeHasNonTrivialCopy(ctx, blk.succ1, blk.jmpArg1Start, blk.jmpArg1Count);

    if (!hasThenCopies && !hasElseCopies) {
      if (blk.succ0 == nextBlkId) {
        emitBrToBlock(ctx, blk, fusedCmpInstId, false, blk.succ1, regsScratch);
      } else if (blk.succ1 == nextBlkId) {
        emitBrToBlock(ctx, blk, fusedCmpInstId, true, blk.succ0, regsScratch);
      } else {
        emitBrToBlock(ctx, blk, fusedCmpInstId, true, blk.succ0, regsScratch);
        emitJmpBlk(ctx, blk.succ1);
      }
      return;
    }

    if (!hasThenCopies) {
      emitBrToBlock(ctx, blk, fusedCmpInstId, true, blk.succ0, regsScratch);
      emitEdgeCopies(ctx, blk.succ1, blk.jmpArg1Start, blk.jmpArg1Count);
      if (blk.succ1 != nextBlkId) emitJmpBlk(ctx, blk.succ1);
      return;
    }

    if (!hasElseCopies) {
      emitBrToBlock(ctx, blk, fusedCmpInstId, false, blk.succ1, regsScratch);
      emitEdgeCopies(ctx, blk.succ0, blk.jmpArg0Start, blk.jmpArg0Count);
      if (blk.succ0 != nextBlkId) emitJmpBlk(ctx, blk.succ0);
      return;
    }

    // Both edges have non-trivial parallel copies
    let f3False: i32 = resolveCondBranchPair(ctx, blk, fusedCmpInstId, false, regsScratch);
    let rs1: i32 = regsScratch[0];
    let rs2: i32 = regsScratch[1];
    let pElseStub: i32 = -1;
    let useLongStub: bool = blk.jmpArg0Count > 256;
    if (useLongStub) {
      rU32(b, rvBWord(f3False ^ 1, rs1, rs2, 8));
      pElseStub = rLen(b);
      rU32(b, rvJWord(RV_ZERO, 0));
    } else {
      pElseStub = rLen(b);
      rU32(b, rvBWord(f3False, rs1, rs2, 0));
    }
    emitEdgeCopies(ctx, blk.succ0, blk.jmpArg0Start, blk.jmpArg0Count);
    emitJmpBlk(ctx, blk.succ0);
    if (useLongStub) rPatchJ(b, pElseStub, rLen(b));
    else rPatchB(b, pElseStub, rLen(b));
    emitEdgeCopies(ctx, blk.succ1, blk.jmpArg1Start, blk.jmpArg1Count);
    if (blk.succ1 != nextBlkId) emitJmpBlk(ctx, blk.succ1);
    return;
  }

  if (term == TERM_RET) {
    if (blk.retVal >= 0) {
      let rLoc: i32 = valLoc(ctx, blk.retVal);
      if (rLoc >= 0 && rLoc != RV_A0) {
        emitLocMove(ctx, RV_A0, rLoc);
      }
    }
    emitEpilogue(ctx);
    return;
  }

  if (term == TERM_UNREACHABLE) {
    rU32(b, 0x00100073); // ebreak
    return;
  }

  emitEpilogue(ctx);
}

// ---------- Public Entry Point ----------

@unsafe
export function emitSsaFnRiscv32(st: RState, ssaFnPtr: usize): bool {
  if (ssaFnPtr == 0) return false;
  let f: SsaFunc = changetype<SsaFunc>(ssaFnPtr);
  if (!isSsaEligibleRv32(f)) return false;

  let raPtr: usize = rv32RegAlloc(ssaFnPtr);
  let ra: Rv32RegAlloc = changetype<Rv32RegAlloc>(raPtr);
  let b: usize = st.buf;

  let calleeMask: i32 = ra.usedCalleeSavedMask;
  let isMinimalLeaf: bool =
    ra.hasCalls == 0 &&
    ra.spillSlotCount == 0 &&
    calleeMask == 0 &&
    ra.maxOutStackArgs == 0;

  let savedRegs: ptr<i32> = alloc(12 * 4) as ptr<i32>;
  let savedCount: i32 = 0;
  for (let i: i32 = 0; i < 12; i++) {
    let r: i32 = calleeGprAt(i);
    if ((calleeMask & (1 << r)) != 0) {
      savedRegs[savedCount] = r;
      savedCount += 1;
    }
  }

  let saveRa: i32 = ra.hasCalls != 0 ? 1 : 0;
  let outArgBytes: i32 = ra.maxOutStackArgs * 4;
  let spillBytes: i32 = ra.spillSlotCount * 4;
  let saveBytes: i32 = (savedCount + saveRa) * 4;
  let rawFrame: i32 = outArgBytes + spillBytes + saveBytes;
  let frameSize: i32 = isMinimalLeaf ? 0 : ((rawFrame + 15) & ~15);
  if (!isMinimalLeaf && frameSize < 16) frameSize = 16;

  let ctxPtr: usize = alloc(sizeof(RvEmitCtx));
  let ctx: RvEmitCtx = changetype<RvEmitCtx>(ctxPtr);
  ctx.st = st;
  ctx.b = b;
  ctx.f = f;
  ctx.ra = ra;
  ctx.hasFrame = isMinimalLeaf ? 0 : 1;
  ctx.saveRa = saveRa;
  ctx.savedCount = savedCount;
  ctx.savedRegs = savedRegs;
  ctx.frameSize = frameSize;
  ctx.spillBase = outArgBytes;
  ctx.saveBase = outArgBytes + spillBytes;
  ctx.isShortBranchFn = (f.instCount <= 128 && f.jmpArgCount <= 64) ? 1 : 0;

  let nBlks: i32 = f.blockCount > 0 ? f.blockCount : 1;
  ctx.blkOffsets = alloc(nBlks * 4) as ptr<i32>;
  for (let i: i32 = 0; i < nBlks; i++) ctx.blkOffsets[i] = 0;
  ctx.jmpPatchCap = 128;
  ctx.jmpPatchCount = 0;
  ctx.jmpPatches = alloc(ctx.jmpPatchCap * 4) as ptr<i32>;
  ctx.jmpTargets = alloc(ctx.jmpPatchCap * 4) as ptr<i32>;
  ctx.jmpKinds = alloc(ctx.jmpPatchCap * 4) as ptr<i32>;
  ctx.pcCap = 32;
  ctx.pcDst = alloc(ctx.pcCap * 4) as ptr<i32>;
  ctx.pcSrc = alloc(ctx.pcCap * 4) as ptr<i32>;

  let addrScratch: usize = alloc(sizeof(RvMemAddr));
  let addr: RvMemAddr = changetype<RvMemAddr>(addrScratch);
  let regsScratch: ptr<i32> = alloc(2 * 4) as ptr<i32>;

  emitPrologue(ctx);

  let orderCount: i32 = f.rpoCount > 0 ? f.rpoCount : f.blockCount;
  if (orderCount <= 0) {
    emitEpilogue(ctx);
    return true;
  }

  for (let ri: i32 = 0; ri < orderCount; ri++) {
    let bId: i32 = f.rpoCount > 0 ? f.rpoPtr[ri] : ri;
    let nextBlkId: i32 = (ri + 1 < orderCount) ? (f.rpoCount > 0 ? f.rpoPtr[ri + 1] : (ri + 1)) : -1;
    ctx.blkOffsets[bId] = rLen(b);

    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));
    let fusedCmpInstId: i32 = findFusedCmpInstId(ctx, blk);

    let curInst: i32 = blk.firstInst;
    if (ri == 0 && curInst >= 0) {
      let first: SsaInst = changetype<SsaInst>(ssaInstPtr(f, curInst));
      if (first.op == OP_PARAM) {
        curInst = emitEntryParams(ctx, curInst);
      }
    }

    while (curInst >= 0) {
      let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, curInst));
      if (curInst != fusedCmpInstId) {
        emitSsaInst(ctx, inst, addr);
      }
      curInst = inst.nextInst;
    }

    emitTerminator(ctx, blk, nextBlkId, fusedCmpInstId, regsScratch);
  }

  // Patch all intra-function block branches and jumps
  for (let pi: i32 = 0; pi < ctx.jmpPatchCount; pi++) {
    let pOff: i32 = ctx.jmpPatches[pi];
    let targetBlk: i32 = ctx.jmpTargets[pi];
    let targetOff: i32 = (targetBlk >= 0 && targetBlk < f.blockCount) ? ctx.blkOffsets[targetBlk] : 0;
    if (ctx.jmpKinds[pi] == PATCH_B) rPatchB(b, pOff, targetOff);
    else rPatchJ(b, pOff, targetOff);
  }

  return true;
}

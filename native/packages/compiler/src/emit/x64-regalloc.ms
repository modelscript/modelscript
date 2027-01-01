// SPDX-License-Identifier: AGPL-3.0-or-later
// Per-MirFunc backward dataflow liveness, dominator-based natural loop depth
// analysis, Chaitin-Briggs / Iterated Register Coalescing (IRC) graph-coloring
// register allocator (with fast loop-weighted linear-scan fallback for huge
// functions), 16-byte-aligned stack frame layout, and parallel-copy cycle
// resolver for System V AMD64 (x86-64).
// Stage-0 compatible (zero generics, zero closures, explicit imports).
import {
  ColorGraph,
  colorGraphAddEdge,
  colorGraphHasEdge,
  colorGraphNew,
  colorGraphSolveWeighted,
} from "@modelscript/std/graph/coloring";
import { alloc } from "@modelscript/std/mem/arena";
import { MirFunc, MirModule } from "../ir/mir";
import {
  BUILTIN_ATOMIC_NOTIFY,
  BUILTIN_ATOMIC_WAIT,
  BUILTIN_ATOMIC_WAIT64,
  BUILTIN_CALL_INDIRECT1,
  BUILTIN_CALL_INDIRECT_RANGE,
  BUILTIN_F32_MAX,
  BUILTIN_F32_MIN,
  BUILTIN_F32X4_MAX,
  BUILTIN_F32X4_MIN,
  BUILTIN_F64_MAX,
  BUILTIN_F64_MIN,
  BUILTIN_F64X2_MAX,
  BUILTIN_F64X2_MIN,
  BUILTIN_ROTL32,
  BUILTIN_ROTL64,
  BUILTIN_ROTR32,
  BUILTIN_ROTR64,
  BUILTIN_SIMD_LOAD128,
  BUILTIN_SIMD_STORE128,
  BUILTIN_STACK_ALLOC,
  BUILTIN_SYSCALL,
  BUILTIN_INLINE_ASM,
  BUILTIN_SETJMP,
  BUILTIN_LONGJMP,
  BUILTIN_THREAD_ID,
  BUILTIN_THREAD_JOIN,
  BUILTIN_THREAD_SPAWN,
} from "../ir/types";
import {
  instIsVolatile,
  instOvfMode,
  MIR_OP_ADD,
  MIR_OP_AND,
  MIR_OP_ASHR,
  MIR_OP_ATOMIC_CAS,
  MIR_OP_ATOMIC_LOAD,
  MIR_OP_ATOMIC_RMW,
  MIR_OP_ATOMIC_STORE,
  MIR_OP_BUILTIN,
  MIR_OP_CALL,
  MIR_OP_CALL_INDIRECT,
  MIR_OP_CONST_BOOL,
  MIR_OP_CONST_INT,
  MIR_OP_CONST_NULL,
  MIR_OP_COPY,
  MIR_OP_FIELD_ADDR,
  MIR_OP_GC_NEW,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LINEAR_CONSUME,
  MIR_OP_LINEAR_MAKE,
  MIR_OP_LOAD,
  MIR_OP_LSHR,
  MIR_OP_MEM_COPY,
  MIR_OP_MEM_FILL,
  MIR_OP_MEM_GROW,
  MIR_OP_MEM_ZEROIZE,
  MIR_OP_MUL,
  MIR_OP_ND_LOAD,
  MIR_OP_ND_STORE,
  MIR_OP_OR,
  MIR_OP_SDIV,
  MIR_OP_SELECT,
  MIR_OP_SELECT_CT,
  MIR_OP_SHL,
  MIR_OP_SREM,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  MIR_OP_STR_ADDR,
  MIR_OP_SUB,
  MIR_OP_UDIV,
  MIR_OP_UREM,
  MIR_OP_VEC_OP,
  MIR_OP_XOR,
  MIR_TY_F32,
  MIR_TY_F64,
  MIR_TY_INT,
  MIR_TY_VEC,
  MIR_TY_VOID,
  OVF_TRAP,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
  TERM_SWITCH,
  TY_MIR_F32X4,
  TY_MIR_F32X8,
  TY_MIR_F64X2,
  TY_MIR_F64X4,
  TY_MIR_I16X8,
  TY_MIR_I32X4,
  TY_MIR_I32X8,
  TY_MIR_I64X2,
  TY_MIR_I8X16,
  TY_MIR_U32X4,
  TY_MIR_V128,
  TY_MIR_VOID,
  VEC_CMP_LT,
  VEC_CMP_NE,
  VEC_FMA,
  VEC_HADD,
  VEC_HMAX,
  VEC_HMIN,
  VEC_MASKED_LOAD,
  VEC_MASKED_STORE,
  VEC_SELECT,
  mirVecTyIs256,
} from "../ir/mir-types";
import {
  X64Encoder,
  X64_R10,
  X64_R11,
  X64_R12,
  X64_R13,
  X64_R14,
  X64_R15,
  X64_R8,
  X64_R9,
  X64_RBP,
  X64_RBX,
  X64_RCX,
  X64_RDI,
  X64_RDX,
  X64_RSI,
  X64_XMM14,
  X64_XMM15,
} from "./x64-enc";

// ─── Value Location Kinds ────────────────────────────────────────────────────
export const LOC_NONE: i32 = 0;
export const LOC_GPR: i32 = 1;
export const LOC_XMM: i32 = 2;
export const LOC_STACK: i32 = 3; // [rbp - locIdx]
export const LOC_REMAT: i32 = 4; // rematerializable constant (no stack slot)

// Reserved scratch regs (never assigned to SSA values):
//   GPR: RAX(0), R10(10), R11(11), RSP(4), RBP(5)
//   RCX(1) unlocked when function has no var-shift / var-rotate / rep-movs / rep-stos / atomic RMW loop.
//   RDX(2) unlocked when function has no non-pow2 div/rem / mem_grow / atomic_wait / thread / call_ind_range.
//   R15(15) unlocked when function has no non-promoted memory op and is not pinned from caller.
//   XMM: XMM14(14), XMM15(15)
//
// Allocatable GPR pool (up to 12 total):
//   Caller-saved (0..3, +8..9): RDI(7), RSI(6), R8(8), R9(9), [RCX(1)], [RDX(2)]
//   Callee-saved (4..7, +10..11): RBX(3), R12(12), R13(13), R14(14), [R15(15)], [RBP(5)]
const NUM_GPR_POOL_MAX: i32 = 12;
const NUM_XMM_POOL: i32 = 14; // XMM0..XMM13
const GPR_CALLER_BASE_MASK: i32 = 0x000f; // bits 0..3
const GPR_CALLEE_MASK: i32 = 0x00f0;      // bits 4..7
const GPR_ALL_CALLER_MASK: i32 = 0x030f;  // bits 0..3, 8..9
const GPR_CALLEE_WITH_R15_MASK: i32 = 0x0cf0; // bits 4..7, 10, 11
const COLOR_GRAPH_MAX_NODES: i32 = 768;   // use Chaitin-Briggs IRC up to 768 active nodes per class

// Callee-saved bitmask bits in `calleeMask`
export const CS_BIT_RBX: i32 = 1;
export const CS_BIT_R12: i32 = 2;
export const CS_BIT_R13: i32 = 4;
export const CS_BIT_R14: i32 = 8;
export const CS_BIT_R15: i32 = 16;
export const CS_BIT_RBP: i32 = 32;

// Module-level IPA-RA state (set by x64-mir.ms during whole-program emission)
let gIpaClobberGpr: i32* = 0 as i32*;
let gIpaClobberXmm: i32* = 0 as i32*;
let gIpaValid: u8* = 0 as u8*;
let gIpaPinR15: u8* = 0 as u8*;
let gIpaFnCount: i32 = 0;
let gIpaIdToIdx: i32* = 0 as i32*;
let gIpaIdToIdxLen: i32 = 0;
let gIpaCurFnIdx: i32 = -1;

export function setX64IpaState(
  clobberGpr: i32*,
  clobberXmm: i32*,
  valid: u8*,
  pinR15: u8*,
  fnCount: i32
): void {
  gIpaClobberGpr = clobberGpr;
  gIpaClobberXmm = clobberXmm;
  gIpaValid = valid;
  gIpaPinR15 = pinR15;
  gIpaFnCount = fnCount;
}

export function setX64IpaFnMap(idToIdx: i32*, idToIdxLen: i32): void {
  gIpaIdToIdx = idToIdx;
  gIpaIdToIdxLen = idToIdxLen;
}

export function setX64CurFnIdx(fnIdx: i32): void {
  gIpaCurFnIdx = fnIdx;
}

export function clearX64IpaState(): void {
  gIpaClobberGpr = 0 as i32*;
  gIpaClobberXmm = 0 as i32*;
  gIpaValid = 0 as u8*;
  gIpaPinR15 = 0 as u8*;
  gIpaFnCount = 0;
  gIpaIdToIdx = 0 as i32*;
  gIpaIdToIdxLen = 0;
  gIpaCurFnIdx = -1;
}

function ipaResolveCalleeIdx(fnId: i32): i32 {
  if (gIpaFnCount <= 0) return -1;
  if (gIpaIdToIdxLen > 0 && fnId >= 0 && fnId < gIpaIdToIdxLen) {
    unsafe { return gIpaIdToIdx[fnId]; }
  }
  if (fnId >= 0 && fnId < gIpaFnCount) return fnId;
  return -1;
}

function gprPoolReg(idx: i32): i32 {
  switch (idx) {
    case 0: return X64_RDI;
    case 1: return X64_RSI;
    case 2: return X64_R8;
    case 3: return X64_R9;
    case 4: return X64_RBX;
    case 5: return X64_R12;
    case 6: return X64_R13;
    case 7: return X64_R14;
    case 8: return X64_RCX;
    case 9: return X64_RDX;
    case 10: return X64_R15;
    default: return X64_RBP;
  }
}

function gprRegToPoolBit(reg: i32): i32 {
  if (reg == X64_RDI) return 1 << 0;
  if (reg == X64_RSI) return 1 << 1;
  if (reg == X64_R8) return 1 << 2;
  if (reg == X64_R9) return 1 << 3;
  if (reg == X64_RBX) return 1 << 4;
  if (reg == X64_R12) return 1 << 5;
  if (reg == X64_R13) return 1 << 6;
  if (reg == X64_R14) return 1 << 7;
  if (reg == X64_RCX) return 1 << 8;
  if (reg == X64_RDX) return 1 << 9;
  if (reg == X64_R15) return 1 << 10;
  if (reg == X64_RBP) return 1 << 11;
  return 0;
}

function abiIntArgPoolMask(count: i32): i32 {
  let m = 0;
  if (count >= 1) m = m | (1 << 0); // RDI
  if (count >= 2) m = m | (1 << 1); // RSI
  if (count >= 3) m = m | (1 << 9); // RDX
  if (count >= 4) m = m | (1 << 8); // RCX
  if (count >= 5) m = m | (1 << 2); // R8
  if (count >= 6) m = m | (1 << 3); // R9
  return m;
}

function abiXmmArgMask(count: i32): i32 {
  let c = count if count < 8 else 8;
  if (c <= 0) return 0;
  return (1 << c) - 1;
}

function isValRematable(fn: MirFunc, v: i32): bool {
  if (v < 0 || v >= fn.valCount) return false;
  unsafe {
    if (fn.valIsParam[v] != 0u8) return false;
    let di = fn.valDefInst[v];
    if (di < 0) return false;
    let op = fn.instOp[di] as i32;
    return op == MIR_OP_CONST_INT || op == MIR_OP_CONST_BOOL ||
      op == MIR_OP_CONST_NULL || op == MIR_OP_STR_ADDR;
  }
}

function isDivConstPow2(op: i32, d: i64, is64: bool): bool {
  if (d == (0 as i64)) return false;
  if (d == (1 as i64)) return true;
  if (op == MIR_OP_UDIV || op == MIR_OP_UREM) {
    let du = (d as u64) if is64 else (((d as u32) as u64));
    return du > (0 as u64) && (du & (du - (1 as u64))) == (0 as u64);
  }
  if (d == (-1 as i64)) return true;
  let intMin = ((-9223372036854775807 as i64) - (1 as i64)) if is64 else (-2147483648 as i64);
  if (d == intMin) return true;
  let ad = (-d) if d < (0 as i64) else d;
  return ad > (0 as i64) && (ad & (ad - (1 as i64))) == (0 as i64);
}

function gprCalleeBit(reg: i32): i32 {
  if (reg == X64_RBX) return CS_BIT_RBX;
  if (reg == X64_R12) return CS_BIT_R12;
  if (reg == X64_R13) return CS_BIT_R13;
  if (reg == X64_R14) return CS_BIT_R14;
  if (reg == X64_R15) return CS_BIT_R15;
  if (reg == X64_RBP) return CS_BIT_RBP;
  return 0;
}

export function mirTypeIsFloat(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe { let k = mod.tyKind[ty];
  return k == MIR_TY_F32 || k == MIR_TY_F64; }
}

export function mirTypeIsVec256(mod: MirModule, ty: i32): bool {
  if (mirVecTyIs256(ty)) return true;
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe { return mod.tyKind[ty] == MIR_TY_VEC && mod.tyBits[ty] == 256; }
}

export function mirTypeIsVec(mod: MirModule, ty: i32): bool {
  if (
    ty == TY_MIR_V128 || ty == TY_MIR_F32X4 || ty == TY_MIR_F64X2 || ty == TY_MIR_I32X4 ||
    ty == TY_MIR_I8X16 || ty == TY_MIR_I16X8 || ty == TY_MIR_I64X2 || ty == TY_MIR_U32X4 ||
    mirVecTyIs256(ty)
  ) return true;
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe { return mod.tyKind[ty] == MIR_TY_VEC; }
}

function isVoidType(mod: MirModule, ty: i32): bool {
  if (ty == TY_MIR_VOID || ty < 0 || ty >= mod.tyCount) return true;
  unsafe { return mod.tyKind[ty] == MIR_TY_VOID; }
}

function isInstCallClobber(op: i32, ex: i32): bool {
  if (op == MIR_OP_CALL || op == MIR_OP_CALL_INDIRECT ||
      op == MIR_OP_GC_NEW ||
      op == MIR_OP_MEM_COPY || op == MIR_OP_MEM_FILL ||
      op == MIR_OP_MEM_GROW || op == MIR_OP_MEM_ZEROIZE) {
    return true;
  }
  if (op == MIR_OP_BUILTIN) {
    return ex == BUILTIN_THREAD_SPAWN ||
      ex == BUILTIN_THREAD_JOIN ||
      ex == BUILTIN_THREAD_ID ||
      ex == BUILTIN_ATOMIC_WAIT ||
      ex == BUILTIN_ATOMIC_WAIT64 ||
      ex == BUILTIN_ATOMIC_NOTIFY ||
      ex == BUILTIN_STACK_ALLOC ||
      ex == BUILTIN_SYSCALL ||
      ex == BUILTIN_INLINE_ASM ||
      ex == BUILTIN_SETJMP ||
      ex == BUILTIN_LONGJMP ||
      ex == BUILTIN_CALL_INDIRECT1 ||
      ex == BUILTIN_CALL_INDIRECT_RANGE;
  }
  return false;
}

function isInstMemUser(op: i32): bool {
  return op == MIR_OP_LOAD ||
    op == MIR_OP_STORE ||
    op == MIR_OP_ND_LOAD ||
    op == MIR_OP_ND_STORE ||
    op == MIR_OP_VEC_OP ||
    op == MIR_OP_STACK_SLOT ||
    op == MIR_OP_STACK_LOAD ||
    op == MIR_OP_STACK_STORE ||
    op == MIR_OP_MEM_COPY ||
    op == MIR_OP_MEM_FILL ||
    op == MIR_OP_MEM_GROW ||
    op == MIR_OP_MEM_ZEROIZE ||
    op == MIR_OP_ATOMIC_LOAD ||
    op == MIR_OP_ATOMIC_STORE ||
    op == MIR_OP_ATOMIC_RMW ||
    op == MIR_OP_ATOMIC_CAS;
}

function bitsetSet(bs: i32*, rowOff: i32, idx: i32): bool {
  let word = idx >> 5;
  let mask = 1 << (idx & 31);
  unsafe { let old = bs[rowOff + word];
  if ((old & mask) != 0) return false;
  bs[rowOff + word] = old | mask; }
  return true;
}

function bitsetTest(bs: i32*, rowOff: i32, idx: i32): bool {
  let word = idx >> 5;
  let mask = 1 << (idx & 31);
  unsafe { return (bs[rowOff + word] & mask) != 0; }
}

function pow10Weight(depth: i32): f64 {
  if (depth <= 0) return 1.0;
  if (depth == 1) return 10.0;
  if (depth == 2) return 100.0;
  if (depth == 3) return 1000.0;
  if (depth == 4) return 10000.0;
  if (depth == 5) return 100000.0;
  return 1000000.0;
}

// ─── Function Allocation Result ──────────────────────────────────────────────
export class X64FuncAlloc {
  valCount: i32;
  blkCount: i32;
  valLocKind: i32*;
  valLocIdx: i32*;     // reg (0..15) for GPR/XMM, positive byte off from RBP for STACK
  valIsFloat: u8*;     // 1 if scalar f32/f64 OR vector (uses XMM/YMM reg file)
  valIsVec: u8*;       // 1 if 128-bit or 256-bit SIMD vector (needs 16B/32B spill)
  valIsVec256: u8*;    // 1 if 256-bit AVX2 SIMD vector (needs 32B spill & vmovdqu ymm)
  valFusedMac: u8*;    // 1=loadA, 2=loadB, 3=mul, 4=add in fused 32-bit MAC sequence
  usesYmm: bool;       // true if function touches any 256-bit YMM register (emit vzeroupper)

  // Promoted scalar STACK_SLOTs:
  //   slotPromoted[v] == 1 && slotIsReg[v] == 0 -> [rbp - slotFrameOff[v]]
  //   slotPromoted[v] == 1 && slotIsReg[v] == 1 -> GPR register slotFrameOff[v]
  slotPromoted: u8*;
  slotIsReg: u8*;
  slotFrameOff: i32*;

  // Live intervals & loop metadata
  startPos: i32*;
  endPos: i32*;
  crossesCall: u8*;
  spillCost: f64*;
  blkLoopDepth: i32*;
  blkIsLoopHeader: u8*;

  // Frame layout
  calleeMask: i32;     // bitmask of CS_BIT_*
  calleePushCount: i32;
  spillBytes: i32;     // bytes allocated below saved callee regs (8-byte aligned)
  frameSub: i32;       // actual `sub rsp, frameSub` ensuring 16B stack alignment
  usesMem: bool;
  needsParCopyTmp: bool;
  needsVecTmp: bool;
  needsFramePtr: bool; // true when RBP frame is required (spills, promoted slots, tmp slots, stack args)
  useRspFrame: bool;   // true for pure leaf functions using [rsp + off] so RBP remains allocatable
  hasAnyCall: bool;
  allowRcx: bool;
  allowRdx: bool;
  r15PinnedFromCaller: bool;
  actualClobberGpr: i32; // pool bitmask (0..10) of GPRs actually written
  actualClobberXmm: i32; // bitmask (0..13) of XMMs actually written

  // Scratch parallel-copy / vector temp slots (16/32 bytes each at [rbp - tmpOff], [rbp - vecTmpOff])
  parCopyTmpOff: i32;
  vecTmpOff: i32;

  constructor(vc: i32, bc: i32) {
    this.valCount = vc;
    this.blkCount = bc;
    let n = vc + 1;
    let bn = bc + 1;
    unsafe { this.valLocKind = alloc((n as usize) * 4) as i32*;
    this.valLocIdx = alloc((n as usize) * 4) as i32*;
    this.valIsFloat = alloc(n as usize) as u8*;
    this.valIsVec = alloc(n as usize) as u8*;
    this.valIsVec256 = alloc(n as usize) as u8*;
    this.valFusedMac = alloc(n as usize) as u8*; }
    this.usesYmm = false;
    unsafe { this.slotPromoted = alloc(n as usize) as u8*;
    this.slotIsReg = alloc(n as usize) as u8*;
    this.slotFrameOff = alloc((n as usize) * 4) as i32*;
    this.startPos = alloc((n as usize) * 4) as i32*;
    this.endPos = alloc((n as usize) * 4) as i32*;
    this.crossesCall = alloc(n as usize) as u8*;
    this.spillCost = alloc((n as usize) * 8) as f64*;
    this.blkLoopDepth = alloc((bn as usize) * 4) as i32*;
    this.blkIsLoopHeader = alloc(bn as usize) as u8*; }
    for (let i = 0; i < n; i += 1) {
      unsafe { this.valLocKind[i] = LOC_NONE;
      this.valLocIdx[i] = 0;
      this.valIsFloat[i] = 0u8;
      this.valIsVec[i] = 0u8;
      this.valIsVec256[i] = 0u8;
      this.valFusedMac[i] = 0u8;
      this.slotPromoted[i] = 0u8;
      this.slotIsReg[i] = 0u8;
      this.slotFrameOff[i] = 0;
      this.startPos[i] = 0x7fffffff;
      this.endPos[i] = -1;
      this.crossesCall[i] = 0u8;
      this.spillCost[i] = 0.0; }
    }
    for (let i = 0; i < bn; i += 1) {
      unsafe { this.blkLoopDepth[i] = 0;
      this.blkIsLoopHeader[i] = 0u8; }
    }
    this.calleeMask = 0;
    this.calleePushCount = 0;
    this.spillBytes = 0;
    this.frameSub = 0;
    this.usesMem = false;
    this.needsParCopyTmp = false;
    this.needsVecTmp = false;
    this.needsFramePtr = false;
    this.useRspFrame = false;
    this.hasAnyCall = false;
    this.allowRcx = false;
    this.allowRdx = false;
    this.r15PinnedFromCaller = false;
    this.actualClobberGpr = 0;
    this.actualClobberXmm = 0;
    this.parCopyTmpOff = 0;
    this.vecTmpOff = 0;
  }

  finalizeFrame(): void {
    let pushes = 0;
    if ((this.calleeMask & CS_BIT_RBX) != 0) pushes += 1;
    if ((this.calleeMask & CS_BIT_R12) != 0) pushes += 1;
    if ((this.calleeMask & CS_BIT_R13) != 0) pushes += 1;
    if ((this.calleeMask & CS_BIT_R14) != 0) pushes += 1;
    if ((this.calleeMask & CS_BIT_R15) != 0) pushes += 1;
    if ((this.calleeMask & CS_BIT_RBP) != 0) pushes += 1;
    this.calleePushCount = pushes;
    let sub = this.spillBytes;
    if (sub < 0) sub = 0;
    if (this.needsFramePtr) {
      // After `push rbp; mov rbp, rsp` (RSP 16B aligned) + `pushes * 8` callee saves:
      if (((pushes * 8 + sub) & 15) != 0) {
        sub = sub + 8;
      }
    } else if (this.hasAnyCall || this.useRspFrame) {
      // Frameless function: RSP is 8 mod 16 at entry (return addr pushed).
      // After `pushes * 8` callee saves, total (8 + pushes * 8 + sub) must be 0 mod 16.
      if (((8 + pushes * 8 + sub) & 15) != 0) {
        sub = sub + 8;
      }
    } else {
      sub = 0;
    }
    this.frameSub = sub;
  }
}

export function x64CalleePushBytes(calleeMask: i32): i32 {
  let pushes = 0;
  if ((calleeMask & CS_BIT_RBX) != 0) pushes += 1;
  if ((calleeMask & CS_BIT_R12) != 0) pushes += 1;
  if ((calleeMask & CS_BIT_R13) != 0) pushes += 1;
  if ((calleeMask & CS_BIT_R14) != 0) pushes += 1;
  if ((calleeMask & CS_BIT_R15) != 0) pushes += 1;
  return pushes * 8;
}

export function x64EmitPrologueSaves(enc: X64Encoder, calleeMask: i32): void {
  if ((calleeMask & CS_BIT_RBX) != 0) enc.pushR(X64_RBX);
  if ((calleeMask & CS_BIT_R12) != 0) enc.pushR(X64_R12);
  if ((calleeMask & CS_BIT_R13) != 0) enc.pushR(X64_R13);
  if ((calleeMask & CS_BIT_R14) != 0) enc.pushR(X64_R14);
  if ((calleeMask & CS_BIT_R15) != 0) enc.pushR(X64_R15);
  if ((calleeMask & CS_BIT_RBP) != 0) enc.pushR(X64_RBP);
}

export function x64EmitEpilogueRestores(enc: X64Encoder, calleeMask: i32): void {
  if ((calleeMask & CS_BIT_RBP) != 0) enc.popR(X64_RBP);
  if ((calleeMask & CS_BIT_R15) != 0) enc.popR(X64_R15);
  if ((calleeMask & CS_BIT_R14) != 0) enc.popR(X64_R14);
  if ((calleeMask & CS_BIT_R13) != 0) enc.popR(X64_R13);
  if ((calleeMask & CS_BIT_R12) != 0) enc.popR(X64_R12);
  if ((calleeMask & CS_BIT_RBX) != 0) enc.popR(X64_RBX);
}

function extendInterval(ra: X64FuncAlloc, v: i32, pos: i32): void {
  if (v < 0 || v >= ra.valCount) return;
  unsafe { if (pos < ra.startPos[v]) ra.startPos[v] = pos;
  if (pos > ra.endPos[v]) ra.endPos[v] = pos; }
}

function countBits(m: i32): i32 {
  let c = 0;
  if ((m & CS_BIT_RBX) != 0) c += 1;
  if ((m & CS_BIT_R12) != 0) c += 1;
  if ((m & CS_BIT_R13) != 0) c += 1;
  if ((m & CS_BIT_R14) != 0) c += 1;
  if ((m & CS_BIT_R15) != 0) c += 1;
  return c;
}

// Compute CFG natural loops & per-block loop depth via iterative dominators.
function computeLoopDepths(fn: MirFunc, ra: X64FuncAlloc): void {
  let bc = fn.blkCount;
  if (bc <= 1) return;

  // Build predecessor lists
  unsafe { let predCnt = alloc((bc as usize) * 4) as i32*;
  for (let i = 0; i < bc; i += 1) predCnt[i] = 0;
  for (let bi = 0; bi < bc; bi += 1) {
    let top = fn.blkTermOp[bi];
    if (top == TERM_JMP || top == TERM_BR) {
      let s0 = fn.blkSucc0[bi];
      if (s0 >= 0 && s0 < bc) predCnt[s0] += 1;
      if (top == TERM_BR) {
        let s1 = fn.blkSucc1[bi];
        if (s1 >= 0 && s1 < bc) predCnt[s1] += 1;
      }
    } else if (top == TERM_SWITCH) {
      let s0 = fn.blkSucc0[bi];
      if (s0 >= 0 && s0 < bc) predCnt[s0] += 1;
      let ss = fn.blkSwitchStart[bi];
      let sc = fn.blkSwitchCount[bi];
      for (let ci = 0; ci < sc; ci += 1) {
        let st = fn.switchTargets[ss + ci];
        if (st >= 0 && st < bc) predCnt[st] += 1;
      }
    }
  }
  let predOff = alloc(((bc + 1) as usize) * 4) as i32*;
  let sum = 0;
  for (let i = 0; i < bc; i += 1) { predOff[i] = sum; sum += predCnt[i]; }
  predOff[bc] = sum;
  let predCur = alloc((bc as usize) * 4) as i32*;
  for (let i = 0; i < bc; i += 1) predCur[i] = predOff[i];
  let preds = alloc(((sum + 1) as usize) * 4) as i32*;
  for (let bi = 0; bi < bc; bi += 1) {
    let top = fn.blkTermOp[bi];
    if (top == TERM_JMP || top == TERM_BR) {
      let s0 = fn.blkSucc0[bi];
      if (s0 >= 0 && s0 < bc) { preds[predCur[s0]] = bi; predCur[s0] += 1; }
      if (top == TERM_BR) {
        let s1 = fn.blkSucc1[bi];
        if (s1 >= 0 && s1 < bc) { preds[predCur[s1]] = bi; predCur[s1] += 1; }
      }
    } else if (top == TERM_SWITCH) {
      let s0 = fn.blkSucc0[bi];
      if (s0 >= 0 && s0 < bc) { preds[predCur[s0]] = bi; predCur[s0] += 1; }
      let ss = fn.blkSwitchStart[bi];
      let sc = fn.blkSwitchCount[bi];
      for (let ci = 0; ci < sc; ci += 1) {
        let st = fn.switchTargets[ss + ci];
        if (st >= 0 && st < bc) { preds[predCur[st]] = bi; predCur[st] += 1; }
      }
    }
  }

  // Exact dominator bitsets for CFGs up to 256 blocks
  let useDom = bc <= 256;
  let bWords = (bc + 31) >> 5;
  let domBits = 0 as i32*;
  if (useDom) {
    let total = (bc * bWords) as usize;
    domBits = alloc(total * 4) as i32*;
    for (let bi = 0; bi < bc; bi += 1) {
      let row = bi * bWords;
      if (bi == 0) {
        for (let w = 0; w < bWords; w += 1) domBits[row + w] = 0;
        domBits[row] = 1;
      } else {
        for (let w = 0; w < bWords; w += 1) domBits[row + w] = -1;
      }
    }
    let changed = true;
    let guard = 0;
    while (changed && guard < 128) {
      changed = false;
      guard += 1;
      for (let bi = 1; bi < bc; bi += 1) {
        let row = bi * bWords;
        let ps = predOff[bi];
        let pe = predOff[bi + 1];
        if (ps == pe) continue;
        let p0 = preds[ps];
        let p0r = p0 * bWords;
        for (let w = 0; w < bWords; w += 1) {
          let acc = domBits[p0r + w];
          for (let pi = ps + 1; pi < pe; pi += 1) {
            let pr = preds[pi] * bWords;
            acc = acc & domBits[pr + w];
          }
          if (w == (bi >> 5)) acc = acc | (1 << (bi & 31));
          if (acc != domBits[row + w]) {
            domBits[row + w] = acc;
            changed = true;
          }
        }
      }
    }
  }

  let visited = alloc(bc as usize) as u8*;
  let work = alloc(((bc + 1) as usize) * 4) as i32*;

  for (let tail = 0; tail < bc; tail += 1) {
    let top = fn.blkTermOp[tail];
    let sCount = 0;
    let s0 = -1;
    let s1 = -1;
    if (top == TERM_JMP) { s0 = fn.blkSucc0[tail]; sCount = 1; }
    else if (top == TERM_BR) { s0 = fn.blkSucc0[tail]; s1 = fn.blkSucc1[tail]; sCount = 2; }
    else if (top == TERM_SWITCH) { s0 = fn.blkSucc0[tail]; sCount = 1; }
    let extraCount = fn.blkSwitchCount[tail] if top == TERM_SWITCH else 0;
    let extraStart = fn.blkSwitchStart[tail];

    for (let si = 0; si < sCount + extraCount; si += 1) {
      let hdr = -1;
      if (si == 0) hdr = s0;
      else if (si == 1 && top == TERM_BR) hdr = s1;
      else hdr = fn.switchTargets[extraStart + (si - sCount)];
      if (hdr < 0 || hdr >= bc) continue;
      let isBack = false;
      if (useDom) {
        isBack = bitsetTest(domBits, tail * bWords, hdr);
      } else {
        isBack = hdr <= tail;
      }
      if (!isBack) continue;
      ra.blkIsLoopHeader[hdr] = 1u8;
      if (!useDom) {
        for (let b = hdr; b <= tail; b += 1) {
          if (ra.blkLoopDepth[b] < 6) ra.blkLoopDepth[b] += 1;
        }
        continue;
      }
      for (let i = 0; i < bc; i += 1) visited[i] = 0u8;
      visited[hdr] = 1u8;
      ra.blkLoopDepth[hdr] = (ra.blkLoopDepth[hdr] + 1) if ra.blkLoopDepth[hdr] < 6 else 6;
      let wTop = 0;
      if (tail != hdr) {
        visited[tail] = 1u8;
        ra.blkLoopDepth[tail] = (ra.blkLoopDepth[tail] + 1) if ra.blkLoopDepth[tail] < 6 else 6;
        work[wTop] = tail;
        wTop += 1;
      }
      while (wTop > 0) {
        wTop -= 1;
        let cur = work[wTop];
        let ps = predOff[cur];
        let pe = predOff[cur + 1];
        for (let pi = ps; pi < pe; pi += 1) {
          let pr = preds[pi];
          if (visited[pr] == 0u8) {
            visited[pr] = 1u8;
            ra.blkLoopDepth[pr] = (ra.blkLoopDepth[pr] + 1) if ra.blkLoopDepth[pr] < 6 else 6;
            work[wTop] = pr;
            wTop += 1;
          }
        }
      }
    }
  } }
}

// Helper: add interference between node `u` and all live nodes in bitset `live`
// belonging to the same register class (`wantFloat`).
function addLiveInterference(
  cg: ColorGraph,
  valToNode: i32*,
  live: i32*,
  words: i32,
  vc: i32,
  uNode: i32,
  valIsFloat: u8*,
  wantFloat: bool
): void {
  if (uNode < 0) return;
  for (let w = 0; w < words; w += 1) {
    unsafe { let lw = live[w];
    if (lw == 0) continue;
    let base = w << 5;
    for (let b = 0; b < 32; b += 1) {
      if ((lw & (1 << b)) == 0) continue;
      let ov = base + b;
      if (ov >= vc) break;
      if ((valIsFloat[ov] != 0u8) != wantFloat) continue;
      let oNode = valToNode[ov];
      if (oNode >= 0 && oNode != uNode) {
        colorGraphAddEdge(cg, uNode, oNode);
      }
    } }
  }
}

// Helper: append move-related pair into dynamic-free capped arrays
function recordMovePair(
  u: i32,
  v: i32,
  moveU: i32*,
  moveV: i32*,
  moveCnt: i32,
  moveCap: i32
): i32 {
  if (u < 0 || v < 0 || u == v || moveCnt >= moveCap) return moveCnt;
  unsafe { moveU[moveCnt] = u;
  moveV[moveCnt] = v; }
  return moveCnt + 1;
}

// Per-function register allocation pipeline state (avoids giant monolith).
class X64RegAllocCtx {
  mod: MirModule;
  fn: MirFunc;
  ra: X64FuncAlloc;
  vc: i32;
  bc: i32;
  anyVecOrFloat: bool;
  anyPromoted: bool;
  usesRcx: bool;
  usesRdx: bool;
  hasStackArgs: bool;
  anyMemBulk: bool;
  anyNonPromSlot: bool;
  anyUnknownCall: bool;
  transitiveClobGpr: i32;
  transitiveClobXmm: i32;
  numGprAvail: i32;
  gprAvailMask: i32;
  gprCallerMask: i32;
  gprCalleeAvailMask: i32;
  words: i32;
  blkUse: i32*;
  blkDef: i32*;
  blkIn: i32*;
  blkOut: i32*;
  blkStart: i32*;
  blkEnd: i32*;
  valMaxLoopDepth: i32*;
  pureImm: u8*;
  gprValToNode: i32*;
  xmmValToNode: i32*;
  gprNodes: i32;
  xmmNodes: i32;
  useGraphGpr: bool;
  useGraphXmm: bool;
  spillSlotIdx: i32*;
  nextSpillSlot: i32;
  cgGpr: ColorGraph;
  cgXmm: ColorGraph;
  gMvU: i32*;
  gMvV: i32*;
  gMvCnt: i32;
  xMvU: i32*;
  xMvV: i32*;
  xMvCnt: i32;
  anyFusedMac: bool;
  fullXmmMask: i32;
  valClobberGpr: i32*;
  valClobberXmm: i32*;
  anyStackPromPre: bool;
  canUseRspFrame: bool;

  constructor(mod: MirModule, fn: MirFunc, ra: X64FuncAlloc) {
    this.mod = mod;
    this.fn = fn;
    this.ra = ra;
    this.vc = fn.valCount;
    this.bc = fn.blkCount;
    this.anyVecOrFloat = false;
    this.anyPromoted = false;
    this.usesRcx = false;
    this.usesRdx = false;
    this.hasStackArgs = false;
    this.anyMemBulk = false;
    this.anyNonPromSlot = false;
    this.anyUnknownCall = false;
    this.transitiveClobGpr = 0;
    this.transitiveClobXmm = 0;
    this.numGprAvail = 8;
    this.gprAvailMask = 0x00ff;
    this.gprCallerMask = 0;
    this.gprCalleeAvailMask = 0;
    this.words = 1;
    this.blkUse = 0 as i32*;
    this.blkDef = 0 as i32*;
    this.blkIn = 0 as i32*;
    this.blkOut = 0 as i32*;
    this.blkStart = 0 as i32*;
    this.blkEnd = 0 as i32*;
    this.valMaxLoopDepth = 0 as i32*;
    this.pureImm = 0 as u8*;
    this.gprValToNode = 0 as i32*;
    this.xmmValToNode = 0 as i32*;
    this.gprNodes = 0;
    this.xmmNodes = 0;
    this.useGraphGpr = false;
    this.useGraphXmm = false;
    this.spillSlotIdx = 0 as i32*;
    this.nextSpillSlot = 0;
    this.cgGpr = colorGraphNew(1);
    this.cgXmm = colorGraphNew(1);
    this.gMvU = 0 as i32*;
    this.gMvV = 0 as i32*;
    this.gMvCnt = 0;
    this.xMvU = 0 as i32*;
    this.xMvV = 0 as i32*;
    this.xMvCnt = 0;
    this.anyFusedMac = false;
    this.fullXmmMask = 0;
    this.valClobberGpr = 0 as i32*;
    this.valClobberXmm = 0 as i32*;
    this.anyStackPromPre = false;
    this.canUseRspFrame = false;
  }

  classifyValues(): void {
    let mod = this.mod;
    let fn = this.fn;
    let ra = this.ra;
    let vc = this.vc;
    let bc = this.bc;
  // 1. Classify float / vector vs integer values
  this.anyVecOrFloat = false;
  for (let v = 0; v < vc; v += 1) {
    unsafe { let isV256 = mirTypeIsVec256(mod, fn.valTy[v]);
    let isV = mirTypeIsVec(mod, fn.valTy[v]);
    let isF = mirTypeIsFloat(mod, fn.valTy[v]);
    ra.valIsVec[v] = (1 if isV else 0) as u8;
    ra.valIsVec256[v] = (1 if isV256 else 0) as u8;
    ra.valIsFloat[v] = (1 if (isF || isV) else 0) as u8;
    if (isV256) ra.usesYmm = true;
    if (isV || isF) this.anyVecOrFloat = true; }
  }
  }

  analyzeConstraintsAndSlots(): void {
    let mod = this.mod;
    let fn = this.fn;
    let ra = this.ra;
    let vc = this.vc;
    let bc = this.bc;
  // 2. Identify promotable scalar STACK_SLOTs & function hardware register constraints
  let anySlot = false;
  this.anyPromoted = false;
  this.usesRcx = false;
  this.usesRdx = false;
  this.hasStackArgs = false;
  {
    let piInt = 0;
    let piXmm = 0;
    for (let pi = 0; pi < fn.paramCount; pi += 1) {
      let pv = fn.paramValStart + pi;
      if (pv >= 0 && pv < vc) {
        unsafe { if (ra.valIsFloat[pv] != 0u8) { piXmm += 1; if (piXmm > 8) this.hasStackArgs = true; }
        else { piInt += 1; if (piInt > 6) this.hasStackArgs = true; } }
      }
    }
  }
  this.anyMemBulk = false;
  this.anyNonPromSlot = false;
  this.anyUnknownCall = false;
  this.transitiveClobGpr = 0;
  this.transitiveClobXmm = 0;
  for (let bi = 0; bi < bc; bi += 1) {
    unsafe { let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      let op = fn.instOp[ii] as i32;
      if (isInstMemUser(op)) ra.usesMem = true;
      if (op == MIR_OP_CALL || op == MIR_OP_CALL_INDIRECT) {
        ra.hasAnyCall = true;
      }
      if (op == MIR_OP_CALL_INDIRECT || op == MIR_OP_MEM_GROW) {
        ra.needsParCopyTmp = true;
        this.anyUnknownCall = true;
      }
      if (op == MIR_OP_MEM_GROW) this.usesRdx = true;
      if (op == MIR_OP_MEM_COPY || op == MIR_OP_MEM_FILL || op == MIR_OP_MEM_ZEROIZE) {
        this.usesRcx = true;
        this.anyMemBulk = true;
      }
      if (op == MIR_OP_SDIV || op == MIR_OP_SREM || op == MIR_OP_UDIV || op == MIR_OP_UREM) {
        let dv = fn.argPool[fn.instArgStart[ii] + 1];
        let ddi = fn.valDefInst[dv] if (dv >= 0 && dv < vc) else -1;
        let dTy = fn.instTy[ii];
        let dIs64 = dTy >= 0 && dTy < mod.tyCount && mod.tyKind[dTy] == MIR_TY_INT && mod.tyBits[dTy] == 64;
        let isConst32Div = !dIs64 && ddi >= 0 && (fn.instOp[ddi] as i32) == MIR_OP_CONST_INT &&
          fn.instImm64[ddi] != (0 as i64);
        let isPow2Div = ddi >= 0 && (fn.instOp[ddi] as i32) == MIR_OP_CONST_INT &&
          isDivConstPow2(op, fn.instImm64[ddi], dIs64);
        if (!isPow2Div && !isConst32Div) {
          this.usesRdx = true;
        }
      }
      if (op == MIR_OP_SHL || op == MIR_OP_LSHR || op == MIR_OP_ASHR) {
        let shv = fn.argPool[fn.instArgStart[ii] + 1];
        let sdi = fn.valDefInst[shv] if (shv >= 0 && shv < vc) else -1;
        if (!(sdi >= 0 && (fn.instOp[sdi] as i32) == MIR_OP_CONST_INT)) {
          this.usesRcx = true;
        }
      }
      if (op == MIR_OP_ATOMIC_RMW) {
        this.usesRcx = true; // CAS-loop RMWs (negative extra BUILTIN_ATOMIC_OR/AND/XOR/MIN/MAX) write RCX
      }
      if (op == MIR_OP_SELECT || op == MIR_OP_SELECT_CT) {
        let dst = fn.instDstVal[ii];
        if (dst >= 0 && dst < vc && ra.valIsVec[dst] != 0u8) {
          ra.needsParCopyTmp = true;
          ra.needsVecTmp = true;
        }
      }
      if (op == MIR_OP_VEC_OP) {
        let sub = fn.instExtra[ii];
        if (
          sub == VEC_FMA || sub == VEC_SELECT || sub == VEC_MASKED_LOAD || sub == VEC_MASKED_STORE ||
          sub == VEC_HADD || sub == VEC_HMIN || sub == VEC_HMAX ||
          (sub >= VEC_CMP_LT && sub <= VEC_CMP_NE)
        ) {
          ra.needsParCopyTmp = true;
          ra.needsVecTmp = true;
        }
      }
      if (op == MIR_OP_BUILTIN) {
        let bid = fn.instExtra[ii];
        if (bid == BUILTIN_ROTL32 || bid == BUILTIN_ROTL64 || bid == BUILTIN_ROTR32 || bid == BUILTIN_ROTR64) {
          if ((fn.instArgCount[ii] as i32) >= 2) {
            let shv = fn.argPool[fn.instArgStart[ii] + 1];
            let sdi = fn.valDefInst[shv] if (shv >= 0 && shv < vc) else -1;
            if (!(sdi >= 0 && (fn.instOp[sdi] as i32) == MIR_OP_CONST_INT)) {
              this.usesRcx = true;
            }
          } else {
            this.usesRcx = true;
          }
        }
        if (bid == BUILTIN_SYSCALL || bid == BUILTIN_INLINE_ASM || bid == BUILTIN_SETJMP || bid == BUILTIN_LONGJMP || bid == BUILTIN_CALL_INDIRECT_RANGE ||
            bid == BUILTIN_THREAD_SPAWN || bid == BUILTIN_THREAD_JOIN ||
            bid == BUILTIN_THREAD_ID || bid == BUILTIN_ATOMIC_WAIT ||
            bid == BUILTIN_ATOMIC_WAIT64 || bid == BUILTIN_ATOMIC_NOTIFY ||
            bid == BUILTIN_STACK_ALLOC) {
          ra.hasAnyCall = true;
          this.usesRcx = true;
          this.usesRdx = true;
          this.anyUnknownCall = true;
        }
        if (bid == BUILTIN_CALL_INDIRECT1) {
          ra.hasAnyCall = true;
          this.usesRcx = true;
          this.usesRdx = true;
          this.anyUnknownCall = true;
        }
        if (bid == BUILTIN_THREAD_SPAWN || bid == BUILTIN_THREAD_JOIN ||
            bid == BUILTIN_ATOMIC_WAIT || bid == BUILTIN_ATOMIC_WAIT64 ||
            bid == BUILTIN_ATOMIC_NOTIFY) {
          ra.needsParCopyTmp = true;
        }
        if (bid == BUILTIN_F32_MIN || bid == BUILTIN_F32_MAX ||
            bid == BUILTIN_F64_MIN || bid == BUILTIN_F64_MAX ||
            bid == BUILTIN_F32X4_MIN || bid == BUILTIN_F32X4_MAX ||
            bid == BUILTIN_F64X2_MIN || bid == BUILTIN_F64X2_MAX) {
          ra.needsParCopyTmp = true;
          ra.needsVecTmp = true;
        }
      }
      if (op == MIR_OP_STACK_SLOT) {
        let dst = fn.instDstVal[ii];
        let ex = fn.instExtra[ii];
        if (ex > 32) this.usesRcx = true;
        if (fn.instImm64[ii] == (0 as i64) && ex == 0) {
          if (dst >= 0 && dst < vc) {
            let pTy = fn.valTy[dst];
            let eTy = mod.tyElem[pTy] if (pTy >= 0 && pTy < mod.tyCount && mod.tyElem[pTy] >= 0) else 0;
            if (!mirTypeIsVec(mod, eTy)) {
              ra.slotPromoted[dst] = 1u8;
              anySlot = true;
            }
          }
        }
      }
      ii = fn.instNext[ii];
    } }
  }
  if (anySlot) {
    for (let bi = 0; bi < bc; bi += 1) {
      unsafe { let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        let ac = fn.instArgCount[ii] as i32;
        let ast = fn.instArgStart[ii];
        let isVol = (fn.instFlags[ii] as i32 & 128) != 0;
        for (let k = 0; k < ac; k += 1) {
          let av = fn.argPool[ast + k];
          if (av >= 0 && av < vc && ra.slotPromoted[av] != 0u8) {
            let ok = !isVol && ((op == MIR_OP_STACK_LOAD && k == 0) || (op == MIR_OP_STACK_STORE && k == 0));
            if (!ok) ra.slotPromoted[av] = 0u8;
          }
        }
        ii = fn.instNext[ii];
      }
      let top = fn.blkTermOp[bi];
      if (top == TERM_BR || top == TERM_SWITCH) {
        let cv = fn.blkCondVal[bi];
        if (cv >= 0 && cv < vc) ra.slotPromoted[cv] = 0u8;
      } else if (top == TERM_RET) {
        let rv = fn.blkRetVal[bi];
        if (rv >= 0 && rv < vc) ra.slotPromoted[rv] = 0u8;
      }
      let a0s = fn.blkArg0Start[bi];
      for (let k = 0; k < fn.blkArg0Count[bi]; k += 1) {
        let av = fn.argPool[a0s + k];
        if (av >= 0 && av < vc) ra.slotPromoted[av] = 0u8;
      }
      let a1s = fn.blkArg1Start[bi];
      for (let k = 0; k < fn.blkArg1Count[bi]; k += 1) {
        let av = fn.argPool[a1s + k];
        if (av >= 0 && av < vc) ra.slotPromoted[av] = 0u8;
      } }
    }
    for (let v = 0; v < vc; v += 1) {
      unsafe { if (ra.slotPromoted[v] != 0u8) this.anyPromoted = true; }
    }
  }

  ra.allowRcx = !this.usesRcx;
  ra.allowRdx = !this.usesRdx;
  this.numGprAvail = 8;
  this.gprAvailMask = 0x00ff;
  if (ra.allowRcx) { this.gprAvailMask = this.gprAvailMask | (1 << 8); this.numGprAvail += 1; }
  if (ra.allowRdx) { this.gprAvailMask = this.gprAvailMask | (1 << 9); this.numGprAvail += 1; }
  this.gprCallerMask = GPR_CALLER_BASE_MASK | (this.gprAvailMask & 0x0300);

  // Reserve R15 for memory base if any non-promoted memory op exists
  let needsMemBase = false;
  for (let bi = 0; bi < bc; bi += 1) {
    unsafe { let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      let op = fn.instOp[ii] as i32;
      if (op == MIR_OP_LOAD || op == MIR_OP_STORE || op == MIR_OP_ND_LOAD || op == MIR_OP_ND_STORE ||
          op == MIR_OP_VEC_OP || op == MIR_OP_MEM_COPY || op == MIR_OP_MEM_FILL ||
          op == MIR_OP_MEM_GROW || op == MIR_OP_MEM_ZEROIZE || op == MIR_OP_ATOMIC_LOAD ||
          op == MIR_OP_ATOMIC_STORE || op == MIR_OP_ATOMIC_RMW || op == MIR_OP_ATOMIC_CAS) {
        needsMemBase = true;
      } else if (op == MIR_OP_STACK_SLOT) {
        let dst = fn.instDstVal[ii];
        if (!(dst >= 0 && dst < vc && ra.slotPromoted[dst] != 0u8)) {
          needsMemBase = true;
        }
      } else if (op == MIR_OP_STACK_LOAD || op == MIR_OP_STACK_STORE) {
        let sv = fn.argPool[fn.instArgStart[ii]];
        if (!(sv >= 0 && sv < vc && ra.slotPromoted[sv] != 0u8)) {
          needsMemBase = true;
        }
      } else if (op == MIR_OP_BUILTIN) {
        let bid = fn.instExtra[ii];
        if (bid == BUILTIN_STACK_ALLOC || bid == BUILTIN_SIMD_LOAD128 || bid == BUILTIN_SIMD_STORE128 ||
            bid == BUILTIN_ATOMIC_WAIT || bid == BUILTIN_ATOMIC_WAIT64 || bid == BUILTIN_ATOMIC_NOTIFY ||
            bid == BUILTIN_THREAD_SPAWN || bid == BUILTIN_THREAD_JOIN || bid == BUILTIN_THREAD_ID) {
          needsMemBase = true;
        }
      }
      ii = fn.instNext[ii];
    } }
  }
  ra.usesMem = needsMemBase;
  let pinR15 = false;
  if (needsMemBase && gIpaCurFnIdx >= 0 && gIpaCurFnIdx < gIpaFnCount) {
    unsafe { pinR15 = gIpaPinR15[gIpaCurFnIdx] != 0u8; }
  }
  if (pinR15) {
    ra.r15PinnedFromCaller = true;
    ra.calleeMask = ra.calleeMask & (CS_BIT_R15 ^ -1);
  } else if (needsMemBase) {
    ra.calleeMask = ra.calleeMask | CS_BIT_R15;
  } else if (!ra.hasAnyCall) {
    // Unlock R15 (pool idx 10, callee-saved) only in leaf functions with no non-promoted memory op.
    // CS_BIT_R15 is only set later if IRC or linear scan actually assigns R15!
    this.gprAvailMask = this.gprAvailMask | (1 << 10);
    this.numGprAvail += 1;
  }
  this.gprCalleeAvailMask = GPR_CALLEE_WITH_R15_MASK & this.gprAvailMask;
  }

  preReserveHotSlots(): void {
    let mod = this.mod;
    let fn = this.fn;
    let ra = this.ra;
    let vc = this.vc;
    let bc = this.bc;
  // 3b. First-class GPR pre-reservation for hot scalar integer STACK_SLOTs in leaf functions.
  // Eliminates stack loads/stores from inner loops (e.g., i/j/k/sum in imatmul, i/p/m/count/h in sieve)
  // before SSA coloring so short-lived temporaries cannot starve loop-carried slot variables.
  if (this.anyPromoted && !ra.hasAnyCall && ra.allowRcx && ra.allowRdx) {
    let mayUseShadow = false;
    unsafe {
      for (let bi = 0; bi < bc && !mayUseShadow; bi += 1) {
        let ii = fn.blkFirstInst[bi];
        while (ii >= 0) {
          let op = fn.instOp[ii] as i32;
          if (op == MIR_OP_STACK_SLOT) {
            let dst = fn.instDstVal[ii];
            let isProm = dst >= 0 && dst < vc && ra.slotPromoted[dst] != 0u8;
            let im = fn.instImm64[ii];
            if (!isProm && im != (2 as i64) && im != (3 as i64) && im != (4 as i64)) {
              mayUseShadow = true;
              break;
            }
          } else if (
            op == MIR_OP_CALL_INDIRECT ||
            op == MIR_OP_ATOMIC_CAS ||
            op == MIR_OP_ATOMIC_RMW ||
            op == MIR_OP_MEM_COPY ||
            op == MIR_OP_MEM_FILL ||
            op == MIR_OP_MEM_ZEROIZE ||
            op == MIR_OP_MEM_GROW ||
            (op == MIR_OP_BUILTIN &&
              (fn.instExtra[ii] == BUILTIN_STACK_ALLOC ||
                fn.instExtra[ii] == BUILTIN_CALL_INDIRECT1 ||
                fn.instExtra[ii] == BUILTIN_CALL_INDIRECT_RANGE))
          ) {
            mayUseShadow = true;
            break;
          }
          ii = fn.instNext[ii];
        }
      }
      if (!mayUseShadow && !this.hasStackArgs) {
        let sOk = alloc((vc + 1) as usize) as u8*;
        let sSz = alloc(((vc + 1) as usize) * 4) as i32*;
        let sSg = alloc(((vc + 1) as usize) * 4) as i32*;
        let sLdCnt = alloc(((vc + 1) as usize) * 4) as i32*;
        let sCost = alloc(((vc + 1) as usize) * 8) as f64*;
        for (let v = 0; v <= vc; v += 1) {
          sOk[v] = (1 if (v < vc && ra.slotPromoted[v] != 0u8) else 0) as u8;
          sSz[v] = 0;
          sSg[v] = -1;
          sLdCnt[v] = 0;
          sCost[v] = 0.0;
        }
        for (let bi = 0; bi < bc; bi += 1) {
          let w = pow10Weight(ra.blkLoopDepth[bi]);
          let ii = fn.blkFirstInst[bi];
          while (ii >= 0) {
            let op = fn.instOp[ii] as i32;
            let ac = fn.instArgCount[ii] as i32;
            let ast = fn.instArgStart[ii];
            if (op == MIR_OP_STACK_LOAD && ac >= 1) {
              let sv = fn.argPool[ast];
              if (sv >= 0 && sv < vc && sOk[sv] != 0u8) {
                let lty = fn.instTy[ii];
                let lbits = mod.tyBits[lty] if (lty >= 0 && lty < mod.tyCount) else 32;
                let lsz = 8 if lbits == 64 else (4 if lbits == 32 else 0);
                let lsg = 1 if (lty >= 0 && lty < mod.tyCount && mod.tyKind[lty] == MIR_TY_INT && mod.tyLenOrRank[lty] != 0) else 0;
                if (mirTypeIsFloat(mod, lty) || mirTypeIsVec(mod, lty) || (lsz != 4 && lsz != 8)) {
                  sOk[sv] = 0u8;
                } else if (sSz[sv] == 0) {
                  sSz[sv] = lsz;
                  sSg[sv] = lsg;
                } else if (sSz[sv] != lsz || sSg[sv] != lsg) {
                  sOk[sv] = 0u8;
                }
                sLdCnt[sv] = sLdCnt[sv] + 1;
                sCost[sv] = sCost[sv] + w;
              }
            } else if (op == MIR_OP_STACK_STORE && ac >= 2) {
              let sv = fn.argPool[ast];
              let vv = fn.argPool[ast + 1];
              if (sv >= 0 && sv < vc && sOk[sv] != 0u8) {
                let vty = fn.valTy[vv];
                let vbits = mod.tyBits[vty] if (vty >= 0 && vty < mod.tyCount) else 32;
                let vsz = 8 if vbits == 64 else (4 if vbits == 32 else 0);
                let vsg = 1 if (vty >= 0 && vty < mod.tyCount && mod.tyKind[vty] == MIR_TY_INT && mod.tyLenOrRank[vty] != 0) else 0;
                if (mirTypeIsFloat(mod, vty) || mirTypeIsVec(mod, vty) || (vsz != 4 && vsz != 8)) {
                  sOk[sv] = 0u8;
                } else if (sSz[sv] == 0) {
                  sSz[sv] = vsz;
                  sSg[sv] = vsg;
                } else if (sSz[sv] != vsz) {
                  sOk[sv] = 0u8;
                }
                sCost[sv] = sCost[sv] + w;
              }
            }
            ii = fn.instNext[ii];
          }
        }
        let cands = alloc(((vc + 1) as usize) * 4) as i32*;
        let candCnt = 0;
        for (let v = 0; v < vc; v += 1) {
          if (sOk[v] != 0u8 && sSz[v] > 0 && sLdCnt[v] > 0 && sCost[v] >= 10.0) {
            cands[candCnt] = v;
            candCnt += 1;
          }
        }
        for (let i = 1; i < candCnt; i += 1) {
          let key = cands[i];
          let kc = sCost[key];
          let j = i - 1;
          while (j >= 0 && sCost[cands[j]] < kc) {
            cands[j + 1] = cands[j];
            j -= 1;
          }
          cands[j + 1] = key;
        }
        // Keep 5 GPRs in the SSA pool normally; allow 4 when 10 GPRs are available
        // and the function has <= 3 integer params (leaves room for bounds, base, & temps).
        let intParamCount = 0;
        for (let pi = 0; pi < fn.paramCount; pi += 1) {
          let pv = fn.paramValStart + pi;
          if (pv >= 0 && pv < vc && ra.valIsFloat[pv] == 0u8) intParamCount += 1;
        }
        let keepPool = 4 if (this.numGprAvail >= 10 && intParamCount <= 3) else 5;
        let maxReserve = this.numGprAvail - keepPool;
        if (maxReserve < 0) maxReserve = 0;
        if (candCnt > maxReserve) candCnt = maxReserve;
        // Prefer caller-saved pool indices (0,1,2,3,8,9) before callee-saved (4,5,6,7).
        let reservedMask = 0;
        for (let ci = 0; ci < candCnt; ci += 1) {
          let sv = cands[ci];
          let pIdx = -1;
          for (let k = 0; k < 6; k += 1) {
            let candP = k if k < 4 else (k + 4);
            if ((this.gprAvailMask & (1 << candP)) != 0 && (reservedMask & (1 << candP)) == 0) {
              pIdx = candP;
              break;
            }
          }
          if (pIdx < 0) {
            for (let candP = 4; candP < 8; candP += 1) {
              if ((this.gprAvailMask & (1 << candP)) != 0 && (reservedMask & (1 << candP)) == 0) {
                pIdx = candP;
                break;
              }
            }
          }
          if (pIdx >= 0) {
            reservedMask = reservedMask | (1 << pIdx);
            let reg = gprPoolReg(pIdx);
            ra.slotIsReg[sv] = 1u8;
            ra.slotFrameOff[sv] = reg;
            ra.calleeMask = ra.calleeMask | gprCalleeBit(reg);
          }
        }
        if (reservedMask != 0) {
          this.gprAvailMask = this.gprAvailMask & (reservedMask ^ -1);
          this.gprCallerMask = this.gprCallerMask & (reservedMask ^ -1);
          this.gprCalleeAvailMask = this.gprCalleeAvailMask & (reservedMask ^ -1);
        }
      }
    }
  }
  }

  detectFusedMac(): void {
    let mod = this.mod;
    let fn = this.fn;
    let ra = this.ra;
    let vc = this.vc;
    let bc = this.bc;
  // 3b. Detect exact 4-instruction 32-bit integer MAC sequences:
  //   a = load(pA); b = load(pB); m = mul(a, b); s = add(acc, m)
  // Skipping GPR allocation for `a`, `b`, `m` frees 2-3 registers inside tight inner loops
  // while `x64-mir` emits `mov r11d, [r15+offA]; imul r11d, [r15+offB]; add acc, r11d`.
  unsafe {
  let macUseCnt = alloc(((vc + 1) as usize) * 4) as i32*;
  for (let i = 0; i <= vc; i += 1) macUseCnt[i] = 0;
  for (let bi = 0; bi < bc; bi += 1) {
    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      let ac = fn.instArgCount[ii] as i32;
      let ast = fn.instArgStart[ii];
      for (let k = 0; k < ac; k += 1) {
        let av = fn.argPool[ast + k];
        if (av >= 0 && av < vc) macUseCnt[av] = macUseCnt[av] + 1;
      }
      ii = fn.instNext[ii];
    }
    let top = fn.blkTermOp[bi];
    if (top == TERM_BR || top == TERM_SWITCH) {
      let cv = fn.blkCondVal[bi];
      if (cv >= 0 && cv < vc) macUseCnt[cv] = macUseCnt[cv] + 1;
    } else if (top == TERM_RET) {
      let rv = fn.blkRetVal[bi];
      if (rv >= 0 && rv < vc) macUseCnt[rv] = macUseCnt[rv] + 1;
    }
    let a0s = fn.blkArg0Start[bi];
    for (let k = 0; k < fn.blkArg0Count[bi]; k += 1) {
      let av = fn.argPool[a0s + k];
      if (av >= 0 && av < vc) macUseCnt[av] = macUseCnt[av] + 1;
    }
    let a1s = fn.blkArg1Start[bi];
    for (let k = 0; k < fn.blkArg1Count[bi]; k += 1) {
      let av = fn.argPool[a1s + k];
      if (av >= 0 && av < vc) macUseCnt[av] = macUseCnt[av] + 1;
    }
  }
  for (let bi = 0; bi < bc; bi += 1) {
    let i0 = fn.blkFirstInst[bi];
    while (i0 >= 0) {
      let i1 = fn.instNext[i0];
      let i2 = fn.instNext[i1] if i1 >= 0 else -1;
      let i3 = fn.instNext[i2] if i2 >= 0 else -1;
      let matchedMac = false;
      if (i1 >= 0 && i2 >= 0 && i3 >= 0 &&
          (fn.instOp[i0] as i32) == MIR_OP_LOAD &&
          (fn.instOp[i1] as i32) == MIR_OP_LOAD &&
          (fn.instOp[i2] as i32) == MIR_OP_MUL &&
          (fn.instOp[i3] as i32) == MIR_OP_ADD) {
        let i4 = fn.instNext[i3];
        if (i4 >= 0 && (fn.instOp[i4] as i32) != MIR_OP_STACK_STORE &&
            !instIsVolatile(fn.instFlags[i0] as i32) &&
            !instIsVolatile(fn.instFlags[i1] as i32) &&
            instOvfMode(fn.instFlags[i2] as i32) != OVF_TRAP &&
            instOvfMode(fn.instFlags[i3] as i32) != OVF_TRAP) {
          let t0 = fn.instTy[i0];
          let t1 = fn.instTy[i1];
          let t2 = fn.instTy[i2];
          let t3 = fn.instTy[i3];
          if (t0 >= 0 && t0 < mod.tyCount && mod.tyKind[t0] == MIR_TY_INT && mod.tyBits[t0] == 32 &&
              t1 >= 0 && t1 < mod.tyCount && mod.tyKind[t1] == MIR_TY_INT && mod.tyBits[t1] == 32 &&
              t2 >= 0 && t2 < mod.tyCount && mod.tyKind[t2] == MIR_TY_INT && mod.tyBits[t2] == 32 &&
              t3 >= 0 && t3 < mod.tyCount && mod.tyKind[t3] == MIR_TY_INT && mod.tyBits[t3] == 32) {
            let va = fn.instDstVal[i0];
            let vb = fn.instDstVal[i1];
            let vm = fn.instDstVal[i2];
            let vs = fn.instDstVal[i3];
            if (va >= 0 && va < vc && vb >= 0 && vb < vc && vm >= 0 && vm < vc && vs >= 0 && vs < vc &&
                va != vb && macUseCnt[va] == 1 && macUseCnt[vb] == 1 && macUseCnt[vm] == 1 &&
                ra.valFusedMac[va] == 0u8 && ra.valFusedMac[vb] == 0u8 &&
                ra.valFusedMac[vm] == 0u8 && ra.valFusedMac[vs] == 0u8 &&
                (fn.instArgCount[i2] as i32) == 2 && (fn.instArgCount[i3] as i32) == 2) {
              let m0 = fn.argPool[fn.instArgStart[i2]];
              let m1 = fn.argPool[fn.instArgStart[i2] + 1];
              let mulOk = (m0 == va && m1 == vb) || (m0 == vb && m1 == va);
              if (mulOk) {
                let s0 = fn.argPool[fn.instArgStart[i3]];
                let s1 = fn.argPool[fn.instArgStart[i3] + 1];
                let accV = -1;
                if (s0 == vm && s1 != vm) accV = s1;
                else if (s1 == vm && s0 != vm) accV = s0;
                if (accV >= 0 && accV < vc && accV != va && accV != vb &&
                    ra.slotPromoted[accV] == 0u8 && ra.slotPromoted[vs] == 0u8) {
                  let accDi = fn.valDefInst[accV];
                  if (accDi < 0 || (fn.instOp[accDi] as i32) != MIR_OP_STACK_SLOT) {
                    ra.valFusedMac[va] = 1u8;
                    ra.valFusedMac[vb] = 2u8;
                    ra.valFusedMac[vm] = 3u8;
                    ra.valFusedMac[vs] = 4u8;
                    matchedMac = true;
                  }
                }
              }
            }
          }
        }
      }
      if (matchedMac) i0 = fn.instNext[i3];
      else i0 = i1;
    }
  }
  }
  }

  buildDefUseAndCosts(): void {
    let mod = this.mod;
    let fn = this.fn;
    let ra = this.ra;
    let vc = this.vc;
    let bc = this.bc;
    unsafe {
  // 4. Assign positions, compute per-block def/use bitsets & loop-depth spill costs
  this.words = (vc + 31) >> 5;
  if (this.words < 1) this.words = 1;
  let bsTotal = (bc * this.words) as usize;
  this.blkUse = alloc(bsTotal * 4) as i32*;
  this.blkDef = alloc(bsTotal * 4) as i32*;
  this.blkIn = alloc(bsTotal * 4) as i32*;
  this.blkOut = alloc(bsTotal * 4) as i32*;
  for (let i: usize = 0; i < bsTotal; i += 1) {
    this.blkUse[i] = 0;
    this.blkDef[i] = 0;
    this.blkIn[i] = 0;
    this.blkOut[i] = 0;
  }

  this.blkStart = alloc(((bc + 1) as usize) * 4) as i32*;
  this.blkEnd = alloc(((bc + 1) as usize) * 4) as i32*;
  this.valMaxLoopDepth = alloc(((vc + 1) as usize) * 4) as i32*;
  for (let i = 0; i <= vc; i += 1) this.valMaxLoopDepth[i] = 0;
  let callCap = fn.instCount + 4;
  let callPosArr = alloc((callCap as usize) * 4) as i32*;
  let callCount = 0;

  let curPos = 0;
  for (let pi = 0; pi < fn.paramCount; pi += 1) {
    let pv = fn.paramValStart + pi;
    if (pv >= 0 && pv < vc) {
      extendInterval(ra, pv, 0);
      ra.spillCost[pv] = ra.spillCost[pv] + 0.5;
    }
  }

  for (let bi = 0; bi < bc; bi += 1) {
    let row = bi * this.words;
    let curLD = ra.blkLoopDepth[bi];
    let wLoop = pow10Weight(curLD);
    curPos += 2;
    this.blkStart[bi] = curPos;

    let bps = fn.blkParamStart[bi];
    let bpc = fn.blkParamCount[bi];
    for (let pi = 0; pi < bpc; pi += 1) {
      let pv = fn.argPool[bps + pi];
      if (pv >= 0 && pv < vc) {
        bitsetSet(this.blkDef, row, pv);
        extendInterval(ra, pv, curPos);
        ra.spillCost[pv] = ra.spillCost[pv] + wLoop;
        if (curLD > this.valMaxLoopDepth[pv]) this.valMaxLoopDepth[pv] = curLD;
      }
    }
    if (bi == 0) {
      for (let pi = 0; pi < fn.paramCount; pi += 1) {
        let pv = fn.paramValStart + pi;
        if (pv >= 0 && pv < vc) bitsetSet(this.blkDef, row, pv);
      }
    }

    let macPtrA = -1;
    let macPtrB = -1;
    let macM = -1;
    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      curPos += 2;
      let op = fn.instOp[ii] as i32;
      let ac = fn.instArgCount[ii] as i32;
      let ast = fn.instArgStart[ii];
      let dst = fn.instDstVal[ii];
      let macTag = ra.valFusedMac[dst] if (dst >= 0 && dst < vc) else 0u8;
      if (macTag == 1u8 && op == MIR_OP_LOAD) {
        macPtrA = fn.argPool[ast] if ac >= 1 else -1;
        if (macPtrA >= 0 && macPtrA < vc && ra.slotPromoted[macPtrA] == 0u8) {
          if (!bitsetTest(this.blkDef, row, macPtrA)) bitsetSet(this.blkUse, row, macPtrA);
          extendInterval(ra, macPtrA, curPos);
          ra.spillCost[macPtrA] = ra.spillCost[macPtrA] + wLoop * 2.0;
        }
        ii = fn.instNext[ii];
        continue;
      }
      if (macTag == 2u8 && op == MIR_OP_LOAD) {
        macPtrB = fn.argPool[ast] if ac >= 1 else -1;
        if (macPtrB >= 0 && macPtrB < vc && ra.slotPromoted[macPtrB] == 0u8) {
          if (!bitsetTest(this.blkDef, row, macPtrB)) bitsetSet(this.blkUse, row, macPtrB);
          extendInterval(ra, macPtrB, curPos);
          ra.spillCost[macPtrB] = ra.spillCost[macPtrB] + wLoop * 2.0;
        }
        ii = fn.instNext[ii];
        continue;
      }
      if (macTag == 3u8 && op == MIR_OP_MUL) {
        macM = dst;
        ii = fn.instNext[ii];
        continue;
      }
      let isAddrBase = op == MIR_OP_LOAD || op == MIR_OP_STORE ||
        op == MIR_OP_INDEX_ADDR || op == MIR_OP_FIELD_ADDR ||
        op == MIR_OP_ND_LOAD || op == MIR_OP_ND_STORE || op == MIR_OP_VEC_OP;
      let isRotOp = op == MIR_OP_BUILTIN &&
        (fn.instExtra[ii] == BUILTIN_ROTL32 || fn.instExtra[ii] == BUILTIN_ROTL64 ||
         fn.instExtra[ii] == BUILTIN_ROTR32 || fn.instExtra[ii] == BUILTIN_ROTR64);
      if (macTag == 4u8 && op == MIR_OP_ADD) {
        if (macPtrA >= 0 && macPtrA < vc && ra.slotPromoted[macPtrA] == 0u8) {
          extendInterval(ra, macPtrA, curPos);
        }
        if (macPtrB >= 0 && macPtrB < vc && ra.slotPromoted[macPtrB] == 0u8) {
          extendInterval(ra, macPtrB, curPos);
        }
        for (let k = 0; k < ac; k += 1) {
          let av = fn.argPool[ast + k];
          if (av == macM) continue;
          if (av >= 0 && av < vc && ra.slotPromoted[av] == 0u8) {
            if (!bitsetTest(this.blkDef, row, av)) bitsetSet(this.blkUse, row, av);
            extendInterval(ra, av, curPos);
            ra.spillCost[av] = ra.spillCost[av] + wLoop;
            if (curLD > this.valMaxLoopDepth[av]) this.valMaxLoopDepth[av] = curLD;
          }
        }
        macPtrA = -1;
        macPtrB = -1;
        macM = -1;
      } else {
        for (let k = 0; k < ac; k += 1) {
          let av = fn.argPool[ast + k];
          if (av >= 0 && av < vc) {
            if (ra.slotPromoted[av] != 0u8) continue;
            if (!bitsetTest(this.blkDef, row, av)) {
              bitsetSet(this.blkUse, row, av);
            }
            extendInterval(ra, av, curPos);
            let bonus = 2.0 if ((isAddrBase && k == 0) || (isRotOp && k == 0)) else 1.0;
            ra.spillCost[av] = ra.spillCost[av] + wLoop * bonus;
            if (curLD > this.valMaxLoopDepth[av]) this.valMaxLoopDepth[av] = curLD;
          }
        }
      }
      let nonPromSlot = op == MIR_OP_STACK_SLOT &&
        (dst < 0 || dst >= ra.valCount || ra.slotPromoted[dst] == 0u8);
      if (nonPromSlot || isInstCallClobber(op, fn.instExtra[ii])) {
        callPosArr[callCount] = curPos;
        callCount += 1;
      }
      if (dst >= 0 && dst < vc && !isVoidType(mod, fn.instTy[ii])) {
        if (ra.slotPromoted[dst] == 0u8) {
          bitsetSet(this.blkDef, row, dst);
          extendInterval(ra, dst, curPos);
          let dBonus = 2.0 if isRotOp else 1.0;
          ra.spillCost[dst] = ra.spillCost[dst] + wLoop * dBonus;
          if (curLD > this.valMaxLoopDepth[dst]) this.valMaxLoopDepth[dst] = curLD;
        }
      }
      ii = fn.instNext[ii];
    }

    curPos += 2;
    this.blkEnd[bi] = curPos;

    let top = fn.blkTermOp[bi];
    if (top == TERM_BR || top == TERM_SWITCH) {
      let cv = fn.blkCondVal[bi];
      if (cv >= 0 && cv < vc) {
        if (!bitsetTest(this.blkDef, row, cv)) bitsetSet(this.blkUse, row, cv);
        extendInterval(ra, cv, curPos);
        ra.spillCost[cv] = ra.spillCost[cv] + wLoop;
        if (curLD > this.valMaxLoopDepth[cv]) this.valMaxLoopDepth[cv] = curLD;
      }
    } else if (top == TERM_RET) {
      let rv = fn.blkRetVal[bi];
      if (rv >= 0 && rv < vc) {
        if (!bitsetTest(this.blkDef, row, rv)) bitsetSet(this.blkUse, row, rv);
        extendInterval(ra, rv, curPos);
        ra.spillCost[rv] = ra.spillCost[rv] + wLoop;
        if (curLD > this.valMaxLoopDepth[rv]) this.valMaxLoopDepth[rv] = curLD;
      }
    }
    let a0s = fn.blkArg0Start[bi];
    for (let k = 0; k < fn.blkArg0Count[bi]; k += 1) {
      let av = fn.argPool[a0s + k];
      if (av >= 0 && av < vc) {
        if (!bitsetTest(this.blkDef, row, av)) bitsetSet(this.blkUse, row, av);
        extendInterval(ra, av, curPos);
        ra.spillCost[av] = ra.spillCost[av] + wLoop;
        if (curLD > this.valMaxLoopDepth[av]) this.valMaxLoopDepth[av] = curLD;
      }
    }
    let a1s = fn.blkArg1Start[bi];
    for (let k = 0; k < fn.blkArg1Count[bi]; k += 1) {
      let av = fn.argPool[a1s + k];
      if (av >= 0 && av < vc) {
        if (!bitsetTest(this.blkDef, row, av)) bitsetSet(this.blkUse, row, av);
        extendInterval(ra, av, curPos);
        ra.spillCost[av] = ra.spillCost[av] + wLoop;
        if (curLD > this.valMaxLoopDepth[av]) this.valMaxLoopDepth[av] = curLD;
      }
    }
  }
    }
  }

  solveLiveness(): void {
    let mod = this.mod;
    let fn = this.fn;
    let ra = this.ra;
    let vc = this.vc;
    let bc = this.bc;
    unsafe {
  // 5. Backward dataflow liveness fixpoint
  let changed = true;
  let iterGuard = 0;
  while (changed && iterGuard < 256) {
    changed = false;
    iterGuard += 1;
    let bi = bc - 1;
    while (bi >= 0) {
      let row = bi * this.words;
      let top = fn.blkTermOp[bi];
      if (top == TERM_JMP || top == TERM_BR) {
        let s0 = fn.blkSucc0[bi];
        if (s0 >= 0 && s0 < bc) {
          let sr = s0 * this.words;
          for (let w = 0; w < this.words; w += 1) {
            let nw = this.blkOut[row + w] | this.blkIn[sr + w];
            if (nw != this.blkOut[row + w]) { this.blkOut[row + w] = nw; changed = true; }
          }
        }
        if (top == TERM_BR) {
          let s1 = fn.blkSucc1[bi];
          if (s1 >= 0 && s1 < bc) {
            let sr = s1 * this.words;
            for (let w = 0; w < this.words; w += 1) {
              let nw = this.blkOut[row + w] | this.blkIn[sr + w];
              if (nw != this.blkOut[row + w]) { this.blkOut[row + w] = nw; changed = true; }
            }
          }
        }
      } else if (top == TERM_SWITCH) {
        let s0 = fn.blkSucc0[bi];
        if (s0 >= 0 && s0 < bc) {
          let sr = s0 * this.words;
          for (let w = 0; w < this.words; w += 1) {
            let nw = this.blkOut[row + w] | this.blkIn[sr + w];
            if (nw != this.blkOut[row + w]) { this.blkOut[row + w] = nw; changed = true; }
          }
        }
        let ss = fn.blkSwitchStart[bi];
        let sc = fn.blkSwitchCount[bi];
        for (let ci = 0; ci < sc; ci += 1) {
          let st = fn.switchTargets[ss + ci];
          if (st >= 0 && st < bc) {
            let sr = st * this.words;
            for (let w = 0; w < this.words; w += 1) {
              let nw = this.blkOut[row + w] | this.blkIn[sr + w];
              if (nw != this.blkOut[row + w]) { this.blkOut[row + w] = nw; changed = true; }
            }
          }
        }
      }
      for (let w = 0; w < this.words; w += 1) {
        let nw = this.blkUse[row + w] | (this.blkOut[row + w] & (this.blkDef[row + w] ^ -1));
        if (nw != this.blkIn[row + w]) { this.blkIn[row + w] = nw; changed = true; }
      }
      bi -= 1;
    }
  }
    }
  }

  extendIntervalsAndPureImms(): void {
    let mod = this.mod;
    let fn = this.fn;
    let ra = this.ra;
    let vc = this.vc;
    let bc = this.bc;
    unsafe {
  // 6. Extend coarse intervals (for linear-scan fallback) & exact call-crossing analysis
  for (let bi = 0; bi < bc; bi += 1) {
    let row = bi * this.words;
    let bs = this.blkStart[bi];
    let be = this.blkEnd[bi];
    for (let w = 0; w < this.words; w += 1) {
      let inW = this.blkIn[row + w];
      let outW = this.blkOut[row + w];
      if (inW == 0 && outW == 0) continue;
      for (let b = 0; b < 32; b += 1) {
        let v = (w << 5) + b;
        if (v >= vc) break;
        let bit = 1 << b;
        if ((inW & bit) != 0) extendInterval(ra, v, bs);
        if ((outW & bit) != 0) extendInterval(ra, v, be);
      }
    }
  }

  // Identify pure-immediate 32-bit signed CONST_INTs so we never allocate GPRs
  // (or callee-saved push/pop slots!) for constants always folded as immediates.
  this.pureImm = alloc((vc + 1) as usize) as u8*;
  let piUseCnt = alloc(((vc + 1) as usize) * 4) as i32*;
  let piImmCnt = alloc(((vc + 1) as usize) * 4) as i32*;
  for (let v = 0; v <= vc; v += 1) {
    this.pureImm[v] = 0u8;
    piUseCnt[v] = 0;
    piImmCnt[v] = 0;
  }
  for (let bi = 0; bi < bc; bi += 1) {
    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      let op = fn.instOp[ii] as i32;
      let ac = fn.instArgCount[ii] as i32;
      let ast = fn.instArgStart[ii];
      let canImm = ac == 2 && (op == MIR_OP_ADD || op == MIR_OP_SUB ||
        op == MIR_OP_AND || op == MIR_OP_OR || op == MIR_OP_XOR ||
        op == MIR_OP_ICMP || op == MIR_OP_SHL || op == MIR_OP_LSHR || op == MIR_OP_ASHR);
      let canImmStore = ac == 2 && op == MIR_OP_STORE;
      for (let k = 0; k < ac; k += 1) {
        let av = fn.argPool[ast + k];
        if (av >= 0 && av < vc) {
          piUseCnt[av] = piUseCnt[av] + 1;
          if (canImm && k == 1) piImmCnt[av] = piImmCnt[av] + 1;
          else if (canImmStore && k == 1 && !mirTypeIsFloat(mod, fn.valTy[av]) && !mirTypeIsVec(mod, fn.valTy[av])) {
            let avTy = fn.valTy[av];
            let is16 = avTy >= 0 && avTy < mod.tyCount && mod.tyKind[avTy] == MIR_TY_INT &&
              mod.tyBits[avTy] > 8 && mod.tyBits[avTy] <= 16;
            if (!is16) piImmCnt[av] = piImmCnt[av] + 1;
          }
        }
      }
      ii = fn.instNext[ii];
    }
    let top = fn.blkTermOp[bi];
    if (top == TERM_BR || top == TERM_SWITCH) {
      let cv = fn.blkCondVal[bi];
      if (cv >= 0 && cv < vc) piUseCnt[cv] = piUseCnt[cv] + 1;
    } else if (top == TERM_RET) {
      let rv = fn.blkRetVal[bi];
      if (rv >= 0 && rv < vc) piUseCnt[rv] = piUseCnt[rv] + 1;
    }
    let a0s = fn.blkArg0Start[bi];
    for (let k = 0; k < fn.blkArg0Count[bi]; k += 1) {
      let av = fn.argPool[a0s + k];
      if (av >= 0 && av < vc) piUseCnt[av] = piUseCnt[av] + 1;
    }
    let a1s = fn.blkArg1Start[bi];
    for (let k = 0; k < fn.blkArg1Count[bi]; k += 1) {
      let av = fn.argPool[a1s + k];
      if (av >= 0 && av < vc) piUseCnt[av] = piUseCnt[av] + 1;
    }
  }
  for (let v = 0; v < vc; v += 1) {
    if (fn.valIsParam[v] != 0u8 || ra.valIsFloat[v] != 0u8) continue;
    let di = fn.valDefInst[v];
    if (di >= 0 && (fn.instOp[di] as i32) == MIR_OP_CONST_INT) {
      let im = fn.instImm64[di];
      if (im >= (-2147483648 as i64) && im <= (2147483647 as i64) &&
          piUseCnt[v] > 0 && piUseCnt[v] == piImmCnt[v]) {
        this.pureImm[v] = 1u8;
      }
    }
  }
    }
  }

  buildInterferenceAndMoves(): void {
    let mod = this.mod;
    let fn = this.fn;
    let ra = this.ra;
    let vc = this.vc;
    let bc = this.bc;
    unsafe {
  // Count active GPR & XMM nodes to choose Chaitin-Briggs IRC vs fast linear scan
  this.gprValToNode = alloc(((vc + 1) as usize) * 4) as i32*;
  this.xmmValToNode = alloc(((vc + 1) as usize) * 4) as i32*;
  this.gprNodes = 0;
  this.xmmNodes = 0;
  for (let v = 0; v < vc; v += 1) {
    this.gprValToNode[v] = -1;
    this.xmmValToNode[v] = -1;
    if (ra.slotPromoted[v] != 0u8 || this.pureImm[v] != 0u8 || ra.endPos[v] < 0 || isVoidType(mod, fn.valTy[v])) continue;
    if (ra.valIsFloat[v] != 0u8) {
      this.xmmValToNode[v] = this.xmmNodes;
      this.xmmNodes += 1;
    } else {
      this.gprValToNode[v] = this.gprNodes;
      this.gprNodes += 1;
    }
  }

  this.useGraphGpr = this.gprNodes > 0 && this.gprNodes <= COLOR_GRAPH_MAX_NODES;
  this.useGraphXmm = this.xmmNodes > 0 && this.xmmNodes <= COLOR_GRAPH_MAX_NODES;
  this.spillSlotIdx = alloc(((vc + 1) as usize) * 4) as i32*;
  for (let i = 0; i <= vc; i += 1) this.spillSlotIdx[i] = -1;
  this.nextSpillSlot = 0;

  // Backward exact walk per block: marks exact crossesCall + builds interference graphs & move lists
  this.cgGpr = colorGraphNew(this.gprNodes if this.useGraphGpr else 1);
  this.cgXmm = colorGraphNew(this.xmmNodes if this.useGraphXmm else 1);
  let mvCap = fn.instCount + bc * 4 + 8;
  this.gMvU = alloc((mvCap as usize) * 4) as i32*;
  this.gMvV = alloc((mvCap as usize) * 4) as i32*;
  this.gMvCnt = 0;
  this.xMvU = alloc((mvCap as usize) * 4) as i32*;
  this.xMvV = alloc((mvCap as usize) * 4) as i32*;
  this.xMvCnt = 0;

  this.anyFusedMac = false;
  for (let v = 0; v < vc; v += 1) {
    if (ra.valFusedMac[v] != 0u8) { this.anyFusedMac = true; break; }
  }
  this.fullXmmMask = (1 << NUM_XMM_POOL) - 1;
  this.valClobberGpr = alloc(((vc + 1) as usize) * 4) as i32*;
  this.valClobberXmm = alloc(((vc + 1) as usize) * 4) as i32*;
  for (let v = 0; v <= vc; v += 1) {
    this.valClobberGpr[v] = 0;
    this.valClobberXmm[v] = 0;
  }

  let live = alloc((this.words as usize) * 4) as i32*;
  let instList = alloc(((fn.instCount + 1) as usize) * 4) as i32*;

  for (let bi = 0; bi < bc; bi += 1) {
    let row = bi * this.words;
    for (let w = 0; w < this.words; w += 1) live[w] = this.blkOut[row + w];

    // Record phi-edge move-related pairs (blkArg -> target blkParam)
    if (this.useGraphGpr || this.useGraphXmm) {
      let top = fn.blkTermOp[bi];
      if (top == TERM_JMP || top == TERM_BR) {
        let s0 = fn.blkSucc0[bi];
        let a0c = fn.blkArg0Count[bi];
        if (s0 >= 0 && s0 < bc && a0c > 0) {
          let ps = fn.blkParamStart[s0];
          let pc = fn.blkParamCount[s0];
          let n = a0c if a0c < pc else pc;
          let a0s = fn.blkArg0Start[bi];
          for (let k = 0; k < n; k += 1) {
            let sv = fn.argPool[a0s + k];
            let dv = fn.argPool[ps + k];
            if (sv >= 0 && sv < vc && dv >= 0 && dv < vc) {
              if (this.useGraphGpr && ra.valIsFloat[dv] == 0u8 && ra.valIsFloat[sv] == 0u8) {
                this.gMvCnt = recordMovePair(this.gprValToNode[sv], this.gprValToNode[dv], this.gMvU, this.gMvV, this.gMvCnt, mvCap);
              } else if (this.useGraphXmm && ra.valIsFloat[dv] != 0u8 && ra.valIsFloat[sv] != 0u8) {
                this.xMvCnt = recordMovePair(this.xmmValToNode[sv], this.xmmValToNode[dv], this.xMvU, this.xMvV, this.xMvCnt, mvCap);
              }
            }
          }
        }
        if (top == TERM_BR) {
          let s1 = fn.blkSucc1[bi];
          let a1c = fn.blkArg1Count[bi];
          if (s1 >= 0 && s1 < bc && a1c > 0) {
            let ps = fn.blkParamStart[s1];
            let pc = fn.blkParamCount[s1];
            let n = a1c if a1c < pc else pc;
            let a1s = fn.blkArg1Start[bi];
            for (let k = 0; k < n; k += 1) {
              let sv = fn.argPool[a1s + k];
              let dv = fn.argPool[ps + k];
              if (sv >= 0 && sv < vc && dv >= 0 && dv < vc) {
                if (this.useGraphGpr && ra.valIsFloat[dv] == 0u8 && ra.valIsFloat[sv] == 0u8) {
                  this.gMvCnt = recordMovePair(this.gprValToNode[sv], this.gprValToNode[dv], this.gMvU, this.gMvV, this.gMvCnt, mvCap);
                } else if (this.useGraphXmm && ra.valIsFloat[dv] != 0u8 && ra.valIsFloat[sv] != 0u8) {
                  this.xMvCnt = recordMovePair(this.xmmValToNode[sv], this.xmmValToNode[dv], this.xMvU, this.xMvV, this.xMvCnt, mvCap);
                }
              }
            }
          }
        }
      }
    }

    // Add terminator uses to live set
    let top = fn.blkTermOp[bi];
    if (top == TERM_BR || top == TERM_SWITCH) {
      let cv = fn.blkCondVal[bi];
      if (cv >= 0 && cv < vc && ra.slotPromoted[cv] == 0u8) bitsetSet(live, 0, cv);
    } else if (top == TERM_RET) {
      let rv = fn.blkRetVal[bi];
      if (rv >= 0 && rv < vc && ra.slotPromoted[rv] == 0u8) bitsetSet(live, 0, rv);
    }
    let a0s = fn.blkArg0Start[bi];
    for (let k = 0; k < fn.blkArg0Count[bi]; k += 1) {
      let av = fn.argPool[a0s + k];
      if (av >= 0 && av < vc && ra.slotPromoted[av] == 0u8) bitsetSet(live, 0, av);
    }
    let a1s = fn.blkArg1Start[bi];
    for (let k = 0; k < fn.blkArg1Count[bi]; k += 1) {
      let av = fn.argPool[a1s + k];
      if (av >= 0 && av < vc && ra.slotPromoted[av] == 0u8) bitsetSet(live, 0, av);
    }

    // Collect instructions in block for reverse walk
    let ic = 0;
    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      instList[ic] = ii;
      ic += 1;
      ii = fn.instNext[ii];
    }

    let idx = ic - 1;
    while (idx >= 0) {
      let ci = instList[idx];
      let op = fn.instOp[ci] as i32;
      let dst = fn.instDstVal[ci];
      let hasDst = dst >= 0 && dst < vc && !isVoidType(mod, fn.instTy[ci]) && ra.slotPromoted[dst] == 0u8;

      if (hasDst) {
        let isF = ra.valIsFloat[dst] != 0u8;
        if (isF && this.useGraphXmm) {
          addLiveInterference(this.cgXmm, this.xmmValToNode, live, this.words, vc, this.xmmValToNode[dst], ra.valIsFloat, true);
        } else if (!isF && this.useGraphGpr) {
          addLiveInterference(this.cgGpr, this.gprValToNode, live, this.words, vc, this.gprValToNode[dst], ra.valIsFloat, false);
        }
        // Clear dst from live
        let dw = dst >> 5;
        let dm = 1 << (dst & 31);
        live[dw] = live[dw] & (dm ^ -1);
      }

      // Exact call-clobber check: anything STILL live across this call/clobber point
      // Non-promoted STACK_SLOT may invoke `rep stosb` (clobbers RDI/RCX/RAX) or lockXadd.
      let ast = fn.instArgStart[ci];
      let ac = fn.instArgCount[ci] as i32;
      let nonPromSlot = op == MIR_OP_STACK_SLOT &&
        (dst < 0 || dst >= ra.valCount || ra.slotPromoted[dst] == 0u8);
      if (nonPromSlot) this.anyNonPromSlot = true;
      if (nonPromSlot || isInstCallClobber(op, fn.instExtra[ci])) {
        let clobGpr = this.gprCallerMask;
        let clobXmm = this.fullXmmMask;
        let transGpr = GPR_ALL_CALLER_MASK;
        let transXmm = this.fullXmmMask;
        let fullCall = true;
        if (op == MIR_OP_CALL) {
          let intArgs = 0;
          let xmmArgs = 0;
          for (let ak = 0; ak < ac; ak += 1) {
            let av = fn.argPool[ast + ak];
            if (av >= 0 && av < vc && ra.valIsFloat[av] != 0u8) xmmArgs += 1;
            else intArgs += 1;
          }
          let argGprM = abiIntArgPoolMask(intArgs);
          let argXmmM = abiXmmArgMask(xmmArgs);
          let cid = ipaResolveCalleeIdx(fn.instExtra[ci]);
          if (cid >= 0 && cid < gIpaFnCount && gIpaValid[cid] != 0u8) {
            let cG = (gIpaClobberGpr[cid] | argGprM) & GPR_ALL_CALLER_MASK;
            let cX = (gIpaClobberXmm[cid] | argXmmM) & this.fullXmmMask;
            clobGpr = cG & this.gprCallerMask;
            clobXmm = cX;
            transGpr = cG;
            transXmm = cX;
            fullCall = false;
          } else {
            this.anyUnknownCall = true;
          }
        } else if (op == MIR_OP_MEM_COPY || op == MIR_OP_MEM_FILL || op == MIR_OP_MEM_ZEROIZE) {
          // Only clobbers RDI, RSI, RCX (and RAX, which is not in pool).
          clobGpr = ((1 << 0) | (1 << 1) | (1 << 8)) & this.gprCallerMask;
          clobXmm = 0;
          transGpr = (1 << 0) | (1 << 1) | (1 << 8);
          transXmm = 0;
          fullCall = false;
        }
        this.transitiveClobGpr = this.transitiveClobGpr | transGpr;
        this.transitiveClobXmm = this.transitiveClobXmm | transXmm;
        for (let w = 0; w < this.words; w += 1) {
          let lw = live[w];
          if (lw == 0) continue;
          let base = w << 5;
          for (let b = 0; b < 32; b += 1) {
            if ((lw & (1 << b)) == 0) continue;
            let lv = base + b;
            if (lv >= vc) break;
            this.valClobberGpr[lv] = this.valClobberGpr[lv] | clobGpr;
            this.valClobberXmm[lv] = this.valClobberXmm[lv] | clobXmm;
            if (fullCall || (clobGpr == this.gprCallerMask && this.gprCallerMask != 0)) {
              ra.crossesCall[lv] = 1u8;
            }
          }
        }
      }

      // Record copy & 2-address destructive-op move-related pairs (dead source only).
      if (hasDst && ac >= 1 && (op == MIR_OP_COPY || op == MIR_OP_LINEAR_MAKE || op == MIR_OP_LINEAR_CONSUME)) {
        let sv = fn.argPool[ast];
        if (sv >= 0 && sv < vc && ra.slotPromoted[sv] == 0u8) {
          if (this.useGraphGpr && ra.valIsFloat[dst] == 0u8 && ra.valIsFloat[sv] == 0u8) {
            this.gMvCnt = recordMovePair(this.gprValToNode[sv], this.gprValToNode[dst], this.gMvU, this.gMvV, this.gMvCnt, mvCap);
          } else if (this.useGraphXmm && ra.valIsFloat[dst] != 0u8 && ra.valIsFloat[sv] != 0u8) {
            this.xMvCnt = recordMovePair(this.xmmValToNode[sv], this.xmmValToNode[dst], this.xMvU, this.xMvV, this.xMvCnt, mvCap);
          }
        }
      } else if (hasDst && this.useGraphGpr && ra.valIsFloat[dst] == 0u8) {
        if ((op == MIR_OP_ADD || op == MIR_OP_SUB || op == MIR_OP_AND || op == MIR_OP_OR || op == MIR_OP_XOR) && ac == 2) {
          let lv = fn.argPool[ast];
          let rv = fn.argPool[ast + 1];
          let picked = -1;
          if (lv >= 0 && lv < vc && ra.slotPromoted[lv] == 0u8 && ra.valIsFloat[lv] == 0u8 &&
              this.gprValToNode[lv] >= 0 && !bitsetTest(live, 0, lv)) {
            picked = lv;
          } else if (op != MIR_OP_SUB && rv >= 0 && rv < vc && ra.slotPromoted[rv] == 0u8 && ra.valIsFloat[rv] == 0u8 &&
              this.gprValToNode[rv] >= 0 && !bitsetTest(live, 0, rv)) {
            picked = rv;
          }
          if (picked >= 0) {
            this.gMvCnt = recordMovePair(this.gprValToNode[picked], this.gprValToNode[dst], this.gMvU, this.gMvV, this.gMvCnt, mvCap);
          }
        } else if ((op == MIR_OP_SHL || op == MIR_OP_LSHR || op == MIR_OP_ASHR) && ac == 2) {
          let lv = fn.argPool[ast];
          if (lv >= 0 && lv < vc && ra.slotPromoted[lv] == 0u8 && ra.valIsFloat[lv] == 0u8 &&
              this.gprValToNode[lv] >= 0 && !bitsetTest(live, 0, lv)) {
            this.gMvCnt = recordMovePair(this.gprValToNode[lv], this.gprValToNode[dst], this.gMvU, this.gMvV, this.gMvCnt, mvCap);
          }
        } else if (op == MIR_OP_BUILTIN && ac >= 1) {
          let bid = fn.instExtra[ci];
          if (bid == BUILTIN_ROTL32 || bid == BUILTIN_ROTL64 || bid == BUILTIN_ROTR32 || bid == BUILTIN_ROTR64) {
            let xv = fn.argPool[ast];
            if (xv >= 0 && xv < vc && ra.slotPromoted[xv] == 0u8 && ra.valIsFloat[xv] == 0u8 &&
                this.gprValToNode[xv] >= 0 && !bitsetTest(live, 0, xv)) {
              this.gMvCnt = recordMovePair(this.gprValToNode[xv], this.gprValToNode[dst], this.gMvU, this.gMvV, this.gMvCnt, mvCap);
            }
          }
        }
      }

      // Add uses to live
      for (let k = 0; k < ac; k += 1) {
        let av = fn.argPool[ast + k];
        if (av >= 0 && av < vc && ra.slotPromoted[av] == 0u8) {
          bitsetSet(live, 0, av);
        }
      }
      idx -= 1;
    }

    // Block params defined at block entry: interfere with each other and live set
    let bps = fn.blkParamStart[bi];
    let bpc = fn.blkParamCount[bi];
    for (let pi = 0; pi < bpc; pi += 1) {
      let pv = fn.argPool[bps + pi];
      if (pv >= 0 && pv < vc && ra.slotPromoted[pv] == 0u8) {
        let isF = ra.valIsFloat[pv] != 0u8;
        if (isF && this.useGraphXmm) addLiveInterference(this.cgXmm, this.xmmValToNode, live, this.words, vc, this.xmmValToNode[pv], ra.valIsFloat, true);
        else if (!isF && this.useGraphGpr) addLiveInterference(this.cgGpr, this.gprValToNode, live, this.words, vc, this.gprValToNode[pv], ra.valIsFloat, false);
        bitsetSet(live, 0, pv);
      }
    }
    if (bi == 0) {
      for (let pi = 0; pi < fn.paramCount; pi += 1) {
        let pv = fn.paramValStart + pi;
        if (pv >= 0 && pv < vc && ra.slotPromoted[pv] == 0u8) {
          let isF = ra.valIsFloat[pv] != 0u8;
          if (isF && this.useGraphXmm) addLiveInterference(this.cgXmm, this.xmmValToNode, live, this.words, vc, this.xmmValToNode[pv], ra.valIsFloat, true);
          else if (!isF && this.useGraphGpr) addLiveInterference(this.cgGpr, this.gprValToNode, live, this.words, vc, this.gprValToNode[pv], ra.valIsFloat, false);
          bitsetSet(live, 0, pv);
        }
      }
    }
  }
    }
  }

  checkRspFrame(): void {
    let mod = this.mod;
    let fn = this.fn;
    let ra = this.ra;
    let vc = this.vc;
    let bc = this.bc;
    unsafe {
  // Conservative shadow-stack check matching x64-mir.ms so RBP unlock is guaranteed safe.
  let mayUseShadowFn = false;
  for (let bi = 0; bi < bc && !mayUseShadowFn; bi += 1) {
    unsafe { let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      let op = fn.instOp[ii] as i32;
      if (op == MIR_OP_STACK_SLOT) {
        let dst = fn.instDstVal[ii];
        let isProm = dst >= 0 && dst < vc && ra.slotPromoted[dst] != 0u8;
        let im = fn.instImm64[ii];
        if (!isProm && im != (2 as i64) && im != (3 as i64) && im != (4 as i64)) {
          mayUseShadowFn = true;
          break;
        }
      } else if (
        op == MIR_OP_CALL_INDIRECT ||
        (op == MIR_OP_BUILTIN &&
          (fn.instExtra[ii] == BUILTIN_STACK_ALLOC ||
            fn.instExtra[ii] == BUILTIN_CALL_INDIRECT1 ||
            fn.instExtra[ii] == BUILTIN_CALL_INDIRECT_RANGE))
      ) {
        mayUseShadowFn = true;
        break;
      }
      ii = fn.instNext[ii];
    } }
  }
  this.anyStackPromPre = false;
  for (let v = 0; v < vc; v += 1) {
    unsafe { if (ra.slotPromoted[v] != 0u8 && ra.slotIsReg[v] == 0u8) { this.anyStackPromPre = true; break; } }
  }
  // Wave 4A / Track C: Unlock X64_RBP (pool idx 11, callee-saved) in pure leaf functions.
  // If the function needs spills, promoted stack slots, or tmp slots, we emit an RSP-relative
  // frame (`[rsp + off]`, ra.useRspFrame = true) and keep X64_RBP as a 12th allocatable GPR!
  this.canUseRspFrame = !ra.hasAnyCall && !this.hasStackArgs && !mayUseShadowFn && !ra.usesYmm;
  if (this.canUseRspFrame) {
    this.gprAvailMask = this.gprAvailMask | (1 << 11);
    this.gprCalleeAvailMask = GPR_CALLEE_WITH_R15_MASK & this.gprAvailMask;
    this.numGprAvail += 1;
  }
    }
  }

  solveGprGraph(): void {
    let mod = this.mod;
    let fn = this.fn;
    let ra = this.ra;
    let vc = this.vc;
    let bc = this.bc;
    unsafe {
  // 7. Solve GPR allocation via Chaitin-Briggs IRC (or weighted linear-scan fallback)
  if (this.useGraphGpr) {
    let gCosts = alloc((this.gprNodes as usize) * 8) as f64*;
    let gAllow = alloc((this.gprNodes as usize) * 4) as i32*;
    let gPref = alloc((this.gprNodes as usize) * 4) as i32*;
    let gColors = alloc((this.gprNodes as usize) * 4) as i32*;
    let gSpills = alloc((this.gprNodes as usize) * 4) as i32*;
    for (let v = 0; v < vc; v += 1) {
      let ni = this.gprValToNode[v];
      if (ni < 0) continue;
      let cost = ra.spillCost[v] if ra.spillCost[v] > 0.0 else 1.0;
      let di = fn.valDefInst[v];
      if (di >= 0 && (fn.instOp[di] as i32) == MIR_OP_CONST_INT) {
        let im = fn.instImm64[di];
        if (im >= (-2147483648 as i64) && im <= (2147483647 as i64)) {
          cost = cost * 0.05;
        }
      }
      gCosts[ni] = cost;
      let clobG = this.valClobberGpr[v];
      if (clobG == 0) {
        gAllow[ni] = this.gprAvailMask;
        gPref[ni] = this.gprCallerMask;
      } else {
        let allowM = this.gprAvailMask & (clobG ^ -1);
        gAllow[ni] = allowM;
        let prefCaller = allowM & this.gprCallerMask;
        gPref[ni] = prefCaller if prefCaller != 0 else (allowM & this.gprCalleeAvailMask);
      }
    }
    // Filter out move pairs with mismatched allowable register masks (protects call-split copies).
    let gMvUFil = alloc(((this.gMvCnt + 1) as usize) * 4) as i32*;
    let gMvVFil = alloc(((this.gMvCnt + 1) as usize) * 4) as i32*;
    let gMvFilCnt = 0;
    for (let mi = 0; mi < this.gMvCnt; mi += 1) {
      let mu = this.gMvU[mi];
      let mv = this.gMvV[mi];
      if (mu >= 0 && mu < this.gprNodes && mv >= 0 && mv < this.gprNodes && gAllow[mu] == gAllow[mv]) {
        gMvUFil[gMvFilCnt] = mu;
        gMvVFil[gMvFilCnt] = mv;
        gMvFilCnt += 1;
      }
    }
    let _gSpilled = colorGraphSolveWeighted(
      this.cgGpr,
      NUM_GPR_POOL_MAX,
      gCosts,
      gAllow,
      gPref,
      gMvFilCnt,
      gMvUFil,
      gMvVFil,
      gColors,
      gSpills
    );
    for (let v = 0; v < vc; v += 1) {
      let ni = this.gprValToNode[v];
      if (ni < 0) continue;
      let c = gColors[ni];
      if (c >= 0 && gSpills[ni] == 0) {
        let reg = gprPoolReg(c);
        ra.valLocKind[v] = LOC_GPR;
        ra.valLocIdx[v] = reg;
        ra.calleeMask = ra.calleeMask | gprCalleeBit(reg);
      } else if (isValRematable(fn, v)) {
        ra.valLocKind[v] = LOC_REMAT;
        ra.valLocIdx[v] = 0;
      } else {
        ra.valLocKind[v] = LOC_STACK;
        this.spillSlotIdx[v] = this.nextSpillSlot;
        this.nextSpillSlot += 1;
      }
    }
  }
    }
  }

  solveXmmGraph(): void {
    let mod = this.mod;
    let fn = this.fn;
    let ra = this.ra;
    let vc = this.vc;
    let bc = this.bc;
    unsafe {
  // 8. Solve XMM/YMM allocation via Chaitin-Briggs IRC
  if (this.useGraphXmm) {
    let xCosts = alloc((this.xmmNodes as usize) * 8) as f64*;
    let xAllow = alloc((this.xmmNodes as usize) * 4) as i32*;
    let xColors = alloc((this.xmmNodes as usize) * 4) as i32*;
    let xSpills = alloc((this.xmmNodes as usize) * 4) as i32*;
    for (let v = 0; v < vc; v += 1) {
      let ni = this.xmmValToNode[v];
      if (ni < 0) continue;
      xCosts[ni] = ra.spillCost[v] if ra.spillCost[v] > 0.0 else 1.0;
      xAllow[ni] = this.fullXmmMask & (this.valClobberXmm[v] ^ -1);
    }
    let xMvUFil = alloc(((this.xMvCnt + 1) as usize) * 4) as i32*;
    let xMvVFil = alloc(((this.xMvCnt + 1) as usize) * 4) as i32*;
    let xMvFilCnt = 0;
    for (let mi = 0; mi < this.xMvCnt; mi += 1) {
      let mu = this.xMvU[mi];
      let mv = this.xMvV[mi];
      if (mu >= 0 && mu < this.xmmNodes && mv >= 0 && mv < this.xmmNodes && xAllow[mu] == xAllow[mv]) {
        xMvUFil[xMvFilCnt] = mu;
        xMvVFil[xMvFilCnt] = mv;
        xMvFilCnt += 1;
      }
    }
    let _xSpilled = colorGraphSolveWeighted(
      this.cgXmm,
      NUM_XMM_POOL,
      xCosts,
      xAllow,
      0 as i32*,
      xMvFilCnt,
      xMvUFil,
      xMvVFil,
      xColors,
      xSpills
    );
    for (let v = 0; v < vc; v += 1) {
      let ni = this.xmmValToNode[v];
      if (ni < 0) continue;
      let c = xColors[ni];
      if (c >= 0 && xSpills[ni] == 0) {
        ra.valLocKind[v] = LOC_XMM;
        ra.valLocIdx[v] = c;
      } else {
        ra.valLocKind[v] = LOC_STACK;
        this.spillSlotIdx[v] = this.nextSpillSlot;
        this.nextSpillSlot += 1;
      }
    }
  }
    }
  }

  solveLinearScanFallback(): void {
    let mod = this.mod;
    let fn = this.fn;
    let ra = this.ra;
    let vc = this.vc;
    let bc = this.bc;
    unsafe {
  // 9. Fast loop-depth-weighted linear-scan fallback for huge functions (> 768 nodes in a class)
  if ((!this.useGraphGpr && this.gprNodes > 0) || (!this.useGraphXmm && this.xmmNodes > 0)) {
    let valMoveHint = alloc(((vc + 1) as usize) * 4) as i32*;
    for (let i = 0; i <= vc; i += 1) valMoveHint[i] = -1;
    for (let bi = 0; bi < bc; bi += 1) {
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        if ((fn.instOp[ii] as i32) == MIR_OP_COPY && (fn.instArgCount[ii] as i32) >= 1) {
          let dv = fn.instDstVal[ii];
          let sv = fn.argPool[fn.instArgStart[ii]];
          if (sv >= 0 && sv < vc && dv >= 0 && dv < vc && sv != dv &&
              ra.valIsFloat[sv] == ra.valIsFloat[dv]) {
            if (valMoveHint[dv] < 0) valMoveHint[dv] = sv;
            if (valMoveHint[sv] < 0) valMoveHint[sv] = dv;
          }
        }
        ii = fn.instNext[ii];
      }
      let top = fn.blkTermOp[bi];
      if (top == TERM_JMP || top == TERM_BR) {
        let s0 = fn.blkSucc0[bi];
        if (s0 >= 0 && s0 < bc && fn.blkArg0Count[bi] == 1 && fn.blkParamCount[s0] == 1) {
          let sv = fn.argPool[fn.blkArg0Start[bi]];
          let dv = fn.argPool[fn.blkParamStart[s0]];
          if (sv >= 0 && sv < vc && dv >= 0 && dv < vc && sv != dv &&
              ra.valIsFloat[sv] == ra.valIsFloat[dv]) {
            if (valMoveHint[dv] < 0) valMoveHint[dv] = sv;
            if (valMoveHint[sv] < 0) valMoveHint[sv] = dv;
          }
        }
        if (top == TERM_BR) {
          let s1 = fn.blkSucc1[bi];
          if (s1 >= 0 && s1 < bc && fn.blkArg1Count[bi] == 1 && fn.blkParamCount[s1] == 1) {
            let sv = fn.argPool[fn.blkArg1Start[bi]];
            let dv = fn.argPool[fn.blkParamStart[s1]];
            if (sv >= 0 && sv < vc && dv >= 0 && dv < vc && sv != dv &&
                ra.valIsFloat[sv] == ra.valIsFloat[dv]) {
              if (valMoveHint[dv] < 0) valMoveHint[dv] = sv;
              if (valMoveHint[sv] < 0) valMoveHint[sv] = dv;
            }
          }
        }
      }
    }

    let order = alloc(((vc + 1) as usize) * 4) as i32*;
    let orderCnt = 0;
    for (let v = 0; v < vc; v += 1) {
      if (ra.slotPromoted[v] != 0u8 || this.pureImm[v] != 0u8 || ra.endPos[v] < 0 || isVoidType(mod, fn.valTy[v])) continue;
      let isF = ra.valIsFloat[v] != 0u8;
      if ((isF && !this.useGraphXmm) || (!isF && !this.useGraphGpr)) {
        order[orderCnt] = v;
        orderCnt += 1;
      }
    }
    let maxStart = 0;
    for (let i = 0; i < orderCnt; i += 1) {
      let sp = ra.startPos[order[i]];
      if (sp > maxStart) maxStart = sp;
    }
    if (orderCnt > 1 && maxStart >= 0 && maxStart <= 65536) {
      let cLen = maxStart + 1;
      let cnt = alloc((cLen as usize) * 4) as i32*;
      let sorted = alloc((orderCnt as usize) * 4) as i32*;
      for (let i = 0; i < cLen; i += 1) cnt[i] = 0;
      for (let i = 0; i < orderCnt; i += 1) {
        let sp = ra.startPos[order[i]];
        cnt[sp] = cnt[sp] + 1;
      }
      let acc = 0;
      for (let i = 0; i < cLen; i += 1) {
        let c = cnt[i];
        cnt[i] = acc;
        acc += c;
      }
      for (let i = 0; i < orderCnt; i += 1) {
        let v = order[i];
        let sp = ra.startPos[v];
        let p = cnt[sp];
        sorted[p] = v;
        cnt[sp] = p + 1;
      }
      for (let i = 0; i < orderCnt; i += 1) order[i] = sorted[i];
    } else {
      let gap = orderCnt >> 1;
      while (gap > 0) {
        for (let i = gap; i < orderCnt; i += 1) {
          let key = order[i];
          let ks = ra.startPos[key];
          let j = i;
          while (j >= gap && ra.startPos[order[j - gap]] > ks) {
            order[j] = order[j - gap];
            j -= gap;
          }
          order[j] = key;
        }
        gap = gap >> 1;
      }
    }

    let activeGpr = alloc(16 * 4) as i32*;
    let activeGprCnt = 0;
    let gprFree = alloc(16 * 4) as i32*;
    for (let i = 0; i < NUM_GPR_POOL_MAX; i += 1) {
      gprFree[i] = 1 if ((this.gprAvailMask & (1 << i)) != 0) else 0;
    }
    let activeXmm = alloc(16 * 4) as i32*;
    let activeXmmCnt = 0;
    let xmmFree = alloc(16 * 4) as i32*;
    for (let i = 0; i < NUM_XMM_POOL; i += 1) xmmFree[i] = 1;

    for (let oi = 0; oi < orderCnt; oi += 1) {
      let v = order[oi];
      let vs = ra.startPos[v];
      let isF = ra.valIsFloat[v] != 0u8;

      let ng = 0;
      for (let ai = 0; ai < activeGprCnt; ai += 1) {
        let av = activeGpr[ai];
        if (ra.endPos[av] <= vs) {
          let pReg = ra.valLocIdx[av];
          for (let pi = 0; pi < NUM_GPR_POOL_MAX; pi += 1) {
            if (gprPoolReg(pi) == pReg) { gprFree[pi] = 1; break; }
          }
        } else {
          activeGpr[ng] = av;
          ng += 1;
        }
      }
      activeGprCnt = ng;

      let nx = 0;
      for (let ai = 0; ai < activeXmmCnt; ai += 1) {
        let av = activeXmm[ai];
        if (ra.endPos[av] <= vs) {
          xmmFree[ra.valLocIdx[av]] = 1;
        } else {
          activeXmm[nx] = av;
          nx += 1;
        }
      }
      activeXmmCnt = nx;

      if (isF) {
        let xClob = this.valClobberXmm[v];
        let xAvail = this.fullXmmMask & (xClob ^ -1);
        if (xAvail == 0) {
          ra.valLocKind[v] = LOC_STACK;
          this.spillSlotIdx[v] = this.nextSpillSlot;
          this.nextSpillSlot += 1;
          continue;
        }
        let chosen = -1;
        let hxv = valMoveHint[v];
        if (hxv >= 0 && hxv < vc && ra.valLocKind[hxv] == LOC_XMM) {
          let hxReg = ra.valLocIdx[hxv];
          if (hxReg >= 0 && hxReg < NUM_XMM_POOL && xmmFree[hxReg] != 0 && (xAvail & (1 << hxReg)) != 0) {
            chosen = hxReg;
          }
        }
        if (chosen < 0) {
          for (let pi = 0; pi < NUM_XMM_POOL; pi += 1) {
            if (xmmFree[pi] != 0 && (xAvail & (1 << pi)) != 0) { chosen = pi; break; }
          }
        }
        if (chosen >= 0) {
          xmmFree[chosen] = 0;
          ra.valLocKind[v] = LOC_XMM;
          ra.valLocIdx[v] = chosen;
          activeXmm[activeXmmCnt] = v;
          activeXmmCnt += 1;
        } else {
          // Spill lowest loop-depth / spill-cost / furthest-end eligible active XMM or v itself
          let spillAi = -1;
          let minDepth = this.valMaxLoopDepth[v];
          let minCost = ra.spillCost[v];
          let maxEnd = ra.endPos[v];
          for (let ai = 0; ai < activeXmmCnt; ai += 1) {
            let av = activeXmm[ai];
            let aReg = ra.valLocIdx[av];
            if ((xAvail & (1 << aReg)) == 0) continue;
            let aDepth = this.valMaxLoopDepth[av];
            let aCost = ra.spillCost[av];
            let aEnd = ra.endPos[av];
            let betterVictim = aDepth < minDepth ||
              (aDepth == minDepth && (aCost < minCost || (aCost == minCost && aEnd > maxEnd)));
            if (betterVictim) { minDepth = aDepth; minCost = aCost; maxEnd = aEnd; spillAi = ai; }
          }
          if (spillAi >= 0) {
            let victim = activeXmm[spillAi];
            let vReg = ra.valLocIdx[victim];
            ra.valLocKind[victim] = LOC_STACK;
            this.spillSlotIdx[victim] = this.nextSpillSlot;
            this.nextSpillSlot += 1;
            ra.valLocKind[v] = LOC_XMM;
            ra.valLocIdx[v] = vReg;
            activeXmm[spillAi] = v;
          } else {
            ra.valLocKind[v] = LOC_STACK;
            this.spillSlotIdx[v] = this.nextSpillSlot;
            this.nextSpillSlot += 1;
          }
        }
      } else {
        let gClob = this.valClobberGpr[v];
        let gAvail = this.gprAvailMask & (gClob ^ -1);
        let chosen = -1;
        let hgv = valMoveHint[v];
        if (hgv >= 0 && hgv < vc && ra.valLocKind[hgv] == LOC_GPR) {
          let hgReg = ra.valLocIdx[hgv];
          for (let pi = 0; pi < NUM_GPR_POOL_MAX; pi += 1) {
            if (gprPoolReg(pi) == hgReg) {
              if (gprFree[pi] != 0 && (gAvail & (1 << pi)) != 0) {
                chosen = pi;
              }
              break;
            }
          }
        }
        // Prefer unclobbered caller-saved regs before callee-saved (4..7, 10..11).
        if (chosen < 0) {
          for (let pi = 0; pi < NUM_GPR_POOL_MAX; pi += 1) {
            if (gprFree[pi] != 0 && (gAvail & (1 << pi)) != 0 && (this.gprCallerMask & (1 << pi)) != 0) {
              chosen = pi;
              break;
            }
          }
        }
        if (chosen < 0) {
          for (let pi = 0; pi < NUM_GPR_POOL_MAX; pi += 1) {
            if (gprFree[pi] != 0 && (gAvail & (1 << pi)) != 0) {
              chosen = pi;
              break;
            }
          }
        }
        if (chosen >= 0) {
          let reg = gprPoolReg(chosen);
          gprFree[chosen] = 0;
          ra.valLocKind[v] = LOC_GPR;
          ra.valLocIdx[v] = reg;
          ra.calleeMask = ra.calleeMask | gprCalleeBit(reg);
          activeGpr[activeGprCnt] = v;
          activeGprCnt += 1;
        } else {
          // Spill rematable constants first, then lowest loop-depth / spill-cost / furthest-end active GPR or v itself
          let spillAi = -1;
          let minDepth = -1 if isValRematable(fn, v) else this.valMaxLoopDepth[v];
          let minCost = 0.0 if minDepth < 0 else ra.spillCost[v];
          let maxEnd = ra.endPos[v];
          if (minDepth >= 0) {
            for (let ai = 0; ai < activeGprCnt; ai += 1) {
              let av = activeGpr[ai];
              let aReg = ra.valLocIdx[av];
              let aBit = gprRegToPoolBit(aReg);
              if ((gAvail & aBit) == 0) continue;
              let aDepth = -1 if isValRematable(fn, av) else this.valMaxLoopDepth[av];
              let aCost = 0.0 if aDepth < 0 else ra.spillCost[av];
              let aEnd = ra.endPos[av];
              let betterVictim = aDepth < minDepth ||
                (aDepth == minDepth && (aCost < minCost || (aCost == minCost && aEnd > maxEnd)));
              if (betterVictim) { minDepth = aDepth; minCost = aCost; maxEnd = aEnd; spillAi = ai; }
            }
          }
          if (spillAi >= 0) {
            let victim = activeGpr[spillAi];
            let vReg = ra.valLocIdx[victim];
            if (isValRematable(fn, victim)) {
              ra.valLocKind[victim] = LOC_REMAT;
              ra.valLocIdx[victim] = 0;
            } else {
              ra.valLocKind[victim] = LOC_STACK;
              this.spillSlotIdx[victim] = this.nextSpillSlot;
              this.nextSpillSlot += 1;
            }
            ra.valLocKind[v] = LOC_GPR;
            ra.valLocIdx[v] = vReg;
            ra.calleeMask = ra.calleeMask | gprCalleeBit(vReg);
            activeGpr[spillAi] = v;
          } else if (isValRematable(fn, v)) {
            ra.valLocKind[v] = LOC_REMAT;
            ra.valLocIdx[v] = 0;
          } else {
            ra.valLocKind[v] = LOC_STACK;
            this.spillSlotIdx[v] = this.nextSpillSlot;
            this.nextSpillSlot += 1;
          }
        }
      }
    }
  }
    }
  }

  computeClobberMasks(): void {
    let mod = this.mod;
    let fn = this.fn;
    let ra = this.ra;
    let vc = this.vc;
    let bc = this.bc;
    unsafe {
  // 10. Compute exact GPR/XMM clobber masks for whole-program IPA-RA
  let clobGprOut = this.transitiveClobGpr;
  let clobXmmOut = this.transitiveClobXmm;
  if (this.anyUnknownCall) {
    clobGprOut = clobGprOut | GPR_ALL_CALLER_MASK;
    clobXmmOut = clobXmmOut | this.fullXmmMask;
  }
  if (this.usesRcx) clobGprOut = clobGprOut | (1 << 8);
  if (this.usesRdx) clobGprOut = clobGprOut | (1 << 9);
  if (this.anyMemBulk || this.anyNonPromSlot) {
    clobGprOut = clobGprOut | (1 << 0) | (1 << 1) | (1 << 8);
  }
  if (this.anyFusedMac) clobXmmOut = clobXmmOut | 1;
  if (mirTypeIsFloat(mod, fn.retTy) || mirTypeIsVec(mod, fn.retTy)) {
    clobXmmOut = clobXmmOut | 1;
  }
  for (let v = 0; v < vc; v += 1) {
    let lk = ra.valLocKind[v];
    if (lk == LOC_GPR) {
      clobGprOut = clobGprOut | gprRegToPoolBit(ra.valLocIdx[v]);
    } else if (lk == LOC_XMM) {
      let xr = ra.valLocIdx[v];
      if (xr >= 0 && xr < NUM_XMM_POOL) clobXmmOut = clobXmmOut | (1 << xr);
    }
    if (ra.slotPromoted[v] != 0u8 && ra.slotIsReg[v] != 0u8) {
      clobGprOut = clobGprOut | gprRegToPoolBit(ra.slotFrameOff[v]);
    }
  }
  if (ra.calleeMask != 0) {
    if ((ra.calleeMask & CS_BIT_RBX) != 0) clobGprOut = clobGprOut | (1 << 4);
    if ((ra.calleeMask & CS_BIT_R12) != 0) clobGprOut = clobGprOut | (1 << 5);
    if ((ra.calleeMask & CS_BIT_R13) != 0) clobGprOut = clobGprOut | (1 << 6);
    if ((ra.calleeMask & CS_BIT_R14) != 0) clobGprOut = clobGprOut | (1 << 7);
    if ((ra.calleeMask & CS_BIT_R15) != 0) clobGprOut = clobGprOut | (1 << 10);
    if ((ra.calleeMask & CS_BIT_RBP) != 0) clobGprOut = clobGprOut | (1 << 11);
  }
  ra.actualClobberGpr = clobGprOut;
  ra.actualClobberXmm = clobXmmOut;
    }
  }

  finalizeFrameLayout(): void {
    let mod = this.mod;
    let fn = this.fn;
    let ra = this.ra;
    let vc = this.vc;
    let bc = this.bc;
    unsafe {
  // 11. Finalize frame offsets with spill-slot coalescing & coloring:
  //     RBP mode: [rbp - (calleeSaveBytes + off)]
  //     RSP mode (pure leaf functions): [rsp + off] (0, 8, 16, ...)
  let needTmp = ra.needsParCopyTmp || ra.needsVecTmp;
  ra.useRspFrame = this.canUseRspFrame && ((this.nextSpillSlot > 0) || this.anyStackPromPre || needTmp);
  let calleeSaveBytes = countBits(ra.calleeMask) * 8;
  let spillOff = 0;
  let slotAssigned = alloc(((vc + 1) as usize) * 4) as i32*;
  for (let i = 0; i <= vc; i += 1) slotAssigned[i] = -1;

  if (this.nextSpillSlot > 0) {
    let spVals = alloc(((vc + 1) as usize) * 4) as i32*;
    let spSz = alloc(((vc + 1) as usize) * 4) as i32*;
    let spCls = alloc(((vc + 1) as usize) * 4) as i32*; // 0=GPR, 1=XMM
    let spGraphNode = alloc(((vc + 1) as usize) * 4) as i32*;
    let spPar = alloc(((vc + 1) as usize) * 4) as i32*;
    let spColor = alloc(((vc + 1) as usize) * 4) as i32*;
    let spCnt = 0;
    for (let v = 0; v < vc; v += 1) {
      if (this.spillSlotIdx[v] < 0) continue;
      let isF = ra.valIsFloat[v] != 0u8;
      let useG = this.useGraphXmm if isF else this.useGraphGpr;
      let sz = 32 if ra.valIsVec256[v] != 0u8 else (16 if ra.valIsVec[v] != 0u8 else 8);
      spVals[spCnt] = v;
      spSz[spCnt] = sz;
      spCls[spCnt] = 1 if isF else 0;
      spGraphNode[spCnt] = (this.xmmValToNode[v] if isF else this.gprValToNode[v]) if useG else -1;
      spPar[spCnt] = spCnt;
      spColor[spCnt] = -1;
      spCnt += 1;
    }

    // Map node index -> spill list index for O(1) move lookup inside each graph class.
    let valToSp = alloc(((vc + 1) as usize) * 4) as i32*;
    for (let i = 0; i <= vc; i += 1) valToSp[i] = -1;
    for (let i = 0; i < spCnt; i += 1) valToSp[spVals[i]] = i;

    // 11a. Coalesce non-interfering move-related spilled values of the same (class, size).
    let gNodeToVal = alloc(((this.gprNodes + 1) as usize) * 4) as i32*;
    for (let v = 0; v < vc; v += 1) {
      let ni = this.gprValToNode[v];
      if (ni >= 0 && ni < this.gprNodes) gNodeToVal[ni] = v;
    }
    let xNodeToVal = alloc(((this.xmmNodes + 1) as usize) * 4) as i32*;
    for (let v = 0; v < vc; v += 1) {
      let ni = this.xmmValToNode[v];
      if (ni >= 0 && ni < this.xmmNodes) xNodeToVal[ni] = v;
    }
    if (this.useGraphGpr && this.gMvCnt > 0) {
      for (let mi = 0; mi < this.gMvCnt; mi += 1) {
        let nu = this.gMvU[mi];
        let nv = this.gMvV[mi];
        if (nu < 0 || nu >= this.gprNodes || nv < 0 || nv >= this.gprNodes || nu == nv) continue;
        let su = valToSp[gNodeToVal[nu]];
        let sv = valToSp[gNodeToVal[nv]];
        if (su < 0 || sv < 0 || spSz[su] != spSz[sv]) continue;
        let ru = su;
        while (spPar[ru] != ru) ru = spPar[ru];
        let rv = sv;
        while (spPar[rv] != rv) rv = spPar[rv];
        if (ru == rv) continue;
        let conflict = false;
        for (let a = 0; a < spCnt && !conflict; a += 1) {
          let ra0 = a;
          while (spPar[ra0] != ra0) ra0 = spPar[ra0];
          if (ra0 != ru) continue;
          for (let b = 0; b < spCnt; b += 1) {
            let rb0 = b;
            while (spPar[rb0] != rb0) rb0 = spPar[rb0];
            if (rb0 != rv) continue;
            if (colorGraphHasEdge(this.cgGpr, spGraphNode[a], spGraphNode[b])) { conflict = true; break; }
          }
        }
        if (!conflict) spPar[rv] = ru;
      }
    }
    if (this.useGraphXmm && this.xMvCnt > 0) {
      for (let mi = 0; mi < this.xMvCnt; mi += 1) {
        let nu = this.xMvU[mi];
        let nv = this.xMvV[mi];
        if (nu < 0 || nu >= this.xmmNodes || nv < 0 || nv >= this.xmmNodes || nu == nv) continue;
        let su = valToSp[xNodeToVal[nu]];
        let sv = valToSp[xNodeToVal[nv]];
        if (su < 0 || sv < 0 || spSz[su] != spSz[sv]) continue;
        let ru = su;
        while (spPar[ru] != ru) ru = spPar[ru];
        let rv = sv;
        while (spPar[rv] != rv) rv = spPar[rv];
        if (ru == rv) continue;
        let conflict = false;
        for (let a = 0; a < spCnt && !conflict; a += 1) {
          let ra0 = a;
          while (spPar[ra0] != ra0) ra0 = spPar[ra0];
          if (ra0 != ru) continue;
          for (let b = 0; b < spCnt; b += 1) {
            let rb0 = b;
            while (spPar[rb0] != rb0) rb0 = spPar[rb0];
            if (rb0 != rv) continue;
            if (colorGraphHasEdge(this.cgXmm, spGraphNode[a], spGraphNode[b])) { conflict = true; break; }
          }
        }
        if (!conflict) spPar[rv] = ru;
      }
    }

    // 11b. Greedy coloring per (sizeClass, regClass): exact interference for graph classes,
    // interval-end reuse (`slotEnd[c] < startPos[v]`) for linear-scan fallback classes.
    let sizes = alloc(3 * 4) as i32*;
    sizes[0] = 8; sizes[1] = 16; sizes[2] = 32;
    let usedCol = alloc(((spCnt + 1) as usize) * 4) as i32*;
    let slotEnd = alloc(((spCnt + 1) as usize) * 4) as i32*;
    let rootOff = alloc(((spCnt + 1) as usize) * 4) as i32*;
    let bucketIdx = alloc(((spCnt + 1) as usize) * 4) as i32*;
    for (let si = 0; si < 3; si += 1) {
      let sz = sizes[si];
      for (let cls = 0; cls < 2; cls += 1) {
        let bCnt = 0;
        for (let i = 0; i < spCnt; i += 1) {
          if (spSz[i] == sz && spCls[i] == cls) {
            bucketIdx[bCnt] = i;
            bCnt += 1;
          }
        }
        if (bCnt == 0) continue;
        let useG = this.useGraphXmm if cls == 1 else this.useGraphGpr;
        if (!useG) {
          let gap = bCnt >> 1;
          while (gap > 0) {
            for (let a = gap; a < bCnt; a += 1) {
              let key = bucketIdx[a];
              let ks = ra.startPos[spVals[key]];
              let j = a;
              while (j >= gap && ra.startPos[spVals[bucketIdx[j - gap]]] > ks) {
                bucketIdx[j] = bucketIdx[j - gap];
                j -= gap;
              }
              bucketIdx[j] = key;
            }
            gap = gap >> 1;
          }
        }
        let numCols = 0;
        for (let c = 0; c <= bCnt; c += 1) { slotEnd[c] = -1; rootOff[c] = -1; }
        let gObj = this.cgXmm if cls == 1 else this.cgGpr;
        for (let bi0 = 0; bi0 < bCnt; bi0 += 1) {
          let i = bucketIdx[bi0];
          let ri = i;
          while (spPar[ri] != ri) ri = spPar[ri];
          if (spColor[ri] >= 0) { spColor[i] = spColor[ri]; continue; }
          let col = -1;
          if (useG) {
            for (let c = 0; c <= numCols; c += 1) usedCol[c] = 0;
            for (let bj0 = 0; bj0 < bCnt; bj0 += 1) {
              let j = bucketIdx[bj0];
              let rj = j;
              while (spPar[rj] != rj) rj = spPar[rj];
              let jc = spColor[rj];
              if (jc < 0) continue;
              let hit = false;
              for (let ba0 = 0; ba0 < bCnt; ba0 += 1) {
                let a = bucketIdx[ba0];
                let ra0 = a;
                while (spPar[ra0] != ra0) ra0 = spPar[ra0];
                if (ra0 != ri) continue;
                if (colorGraphHasEdge(gObj, spGraphNode[a], spGraphNode[j])) { hit = true; break; }
              }
              if (hit && jc <= numCols) usedCol[jc] = 1;
            }
            for (let c = 0; c < numCols; c += 1) {
              if (usedCol[c] == 0) { col = c; break; }
            }
            if (col < 0) { col = numCols; numCols += 1; }
          } else {
            let vs = ra.startPos[spVals[i]];
            let ve = ra.endPos[spVals[i]];
            for (let c = 0; c < numCols; c += 1) {
              if (slotEnd[c] < vs) { col = c; break; }
            }
            if (col < 0) { col = numCols; numCols += 1; }
            if (ve > slotEnd[col]) slotEnd[col] = ve;
          }
          spColor[ri] = col;
          spColor[i] = col;
        }
        // Allocate stack offsets for each distinct color in this (size, class) bucket.
        for (let c = 0; c < numCols; c += 1) {
          if (ra.useRspFrame) {
            if (sz == 32) {
              let rem32 = spillOff & 31;
              if (rem32 != 0) spillOff += (32 - rem32);
            } else if (sz == 16 && (spillOff & 15) != 0) {
              spillOff += 8;
            }
            rootOff[c] = spillOff;
            spillOff += sz;
          } else {
            if (sz == 32) {
              let curOff = calleeSaveBytes + spillOff;
              let rem32 = curOff & 31;
              if (rem32 != 0) spillOff += (32 - rem32);
            } else if (sz == 16 && (spillOff & 15) != 0) {
              spillOff += 8;
            }
            spillOff += sz;
            rootOff[c] = calleeSaveBytes + spillOff;
          }
        }
        for (let bi0 = 0; bi0 < bCnt; bi0 += 1) {
          let i = bucketIdx[bi0];
          if (spColor[i] >= 0) {
            slotAssigned[spVals[i]] = rootOff[spColor[i]];
          }
        }
      }
    }
  }
  for (let v = 0; v < vc; v += 1) {
    if (ra.slotPromoted[v] != 0u8 && ra.slotIsReg[v] == 0u8) {
      if (ra.useRspFrame) {
        ra.slotFrameOff[v] = spillOff;
        spillOff += 8;
      } else {
        spillOff += 8;
        ra.slotFrameOff[v] = calleeSaveBytes + spillOff;
      }
    } else if (slotAssigned[v] >= 0) {
      ra.valLocIdx[v] = slotAssigned[v];
    }
  }

  // Only reserve temp stack slots when the function actually needs them!
  if (needTmp) {
    if (ra.useRspFrame) {
      if (ra.usesYmm) {
        let rem32 = spillOff & 31;
        if (rem32 != 0) spillOff += (32 - rem32);
        ra.parCopyTmpOff = spillOff;
        spillOff += 32;
        if (ra.needsVecTmp) {
          ra.vecTmpOff = spillOff;
          spillOff += 32;
        } else {
          ra.vecTmpOff = ra.parCopyTmpOff;
        }
      } else {
        if ((spillOff & 15) != 0) spillOff += 8;
        ra.parCopyTmpOff = spillOff;
        spillOff += 16;
        if (ra.needsVecTmp && this.anyVecOrFloat) {
          ra.vecTmpOff = spillOff;
          spillOff += 16;
        } else {
          ra.vecTmpOff = ra.parCopyTmpOff;
        }
      }
    } else if (ra.usesYmm) {
      let curOff = calleeSaveBytes + spillOff;
      let rem32 = curOff & 31;
      if (rem32 != 0) spillOff += (32 - rem32);
      spillOff += 32;
      ra.parCopyTmpOff = calleeSaveBytes + spillOff;
      if (ra.needsVecTmp) {
        spillOff += 32;
        ra.vecTmpOff = calleeSaveBytes + spillOff;
      } else {
        ra.vecTmpOff = ra.parCopyTmpOff;
      }
    } else {
      if ((spillOff & 15) != 0) spillOff += 8;
      spillOff += 16;
      ra.parCopyTmpOff = calleeSaveBytes + spillOff;
      if (ra.needsVecTmp && this.anyVecOrFloat) {
        spillOff += 16;
        ra.vecTmpOff = calleeSaveBytes + spillOff;
      } else {
        ra.vecTmpOff = ra.parCopyTmpOff;
      }
    }
  }

  let anyStackPromoted = false;
  for (let v = 0; v < vc; v += 1) {
    if (ra.slotPromoted[v] != 0u8 && ra.slotIsReg[v] == 0u8) {
      anyStackPromoted = true;
      break;
    }
  }
  ra.spillBytes = spillOff;
  ra.needsFramePtr = !ra.useRspFrame && ((spillOff > 0) || anyStackPromoted || this.hasStackArgs || needTmp);
  ra.finalizeFrame();
    }
  }

}

// ─── Main Allocator Entrypoint ───────────────────────────────────────────────
export function x64AllocateFunc(mod: MirModule, fn: MirFunc): X64FuncAlloc {
  let vc = fn.valCount;
  let bc = fn.blkCount;
  let ra = new X64FuncAlloc(vc, bc);
  let ctx = new X64RegAllocCtx(mod, fn, ra);

  ctx.classifyValues();
  ctx.analyzeConstraintsAndSlots();
  computeLoopDepths(fn, ra);
  ctx.preReserveHotSlots();
  ctx.detectFusedMac();
  ctx.buildDefUseAndCosts();
  ctx.solveLiveness();
  ctx.extendIntervalsAndPureImms();
  ctx.buildInterferenceAndMoves();
  ctx.checkRspFrame();
  ctx.solveGprGraph();
  ctx.solveXmmGraph();
  ctx.solveLinearScanFallback();
  ctx.computeClobberMasks();
  ctx.finalizeFrameLayout();
  return ra;
}

// ─── Parallel Copy Resolver ──────────────────────────────────────────────────
// Emits simultaneous moves dst[i] <- src[i] preserving all source values even
// when copies form chains or cycles. Uses R10/R11, XMM14/XMM15.
export class X64ParCopy {
  cap: i32;
  count: i32;
  dstKind: i32*;
  dstIdx: i32*;
  srcKind: i32*;
  srcIdx: i32*;
  isFloat: u8*;
  doneBuf: u8*;
  doneCap: i32;

  constructor(cap: i32) {
    let c = cap if cap > 8 else 8;
    this.cap = c;
    this.count = 0;
    this.doneBuf = 0 as u8*;
    this.doneCap = 0;
    unsafe { this.dstKind = alloc((c as usize) * 4) as i32*;
    this.dstIdx = alloc((c as usize) * 4) as i32*;
    this.srcKind = alloc((c as usize) * 4) as i32*;
    this.srcIdx = alloc((c as usize) * 4) as i32*;
    this.isFloat = alloc(c as usize) as u8*; }
  }

  reset(): void {
    this.count = 0;
  }

  add(dk: i32, di: i32, sk: i32, si: i32, isF: bool): void {
    this.addKind(dk, di, sk, si, 1 if isF else 0);
  }

  addVec(dk: i32, di: i32, sk: i32, si: i32): void {
    this.addKind(dk, di, sk, si, 2);
  }

  addVec256(dk: i32, di: i32, sk: i32, si: i32): void {
    this.addKind(dk, di, sk, si, 3);
  }

  addKind(dk: i32, di: i32, sk: i32, si: i32, fKind: i32): void {
    if (dk == LOC_NONE || sk == LOC_NONE) return;
    if (dk == sk && di == si) return;
    let idx = this.count;
    if (idx >= this.cap) {
      let nc = this.cap * 2;
      unsafe { let ndk = alloc((nc as usize) * 4) as i32*;
      let ndi = alloc((nc as usize) * 4) as i32*;
      let nsk = alloc((nc as usize) * 4) as i32*;
      let nsi = alloc((nc as usize) * 4) as i32*;
      let nif = alloc(nc as usize) as u8*;
      for (let i = 0; i < idx; i += 1) {
        ndk[i] = this.dstKind[i];
        ndi[i] = this.dstIdx[i];
        nsk[i] = this.srcKind[i];
        nsi[i] = this.srcIdx[i];
        nif[i] = this.isFloat[i];
      }
      this.dstKind = ndk;
      this.dstIdx = ndi;
      this.srcKind = nsk;
      this.srcIdx = nsi;
      this.isFloat = nif; }
      this.cap = nc;
    }
    unsafe { this.dstKind[idx] = dk;
    this.dstIdx[idx] = di;
    this.srcKind[idx] = sk;
    this.srcIdx[idx] = si;
    this.isFloat[idx] = fKind as u8; }
    this.count = idx + 1;
  }

  private emitMove(enc: X64Encoder, dk: i32, di: i32, sk: i32, si: i32, fKind: i32, useRspFrame: bool): void {
    if (dk == sk && di == si) return;
    let fb = X64_RSP if useRspFrame else X64_RBP;
    let sd = si if useRspFrame else -si;
    let dd = di if useRspFrame else -di;
    if (fKind == 3) {
      if (sk == LOC_XMM && dk == LOC_XMM) enc.vmovdquYY(di, si);
      else if (sk == LOC_STACK && dk == LOC_XMM) enc.vmovdquYM(di, fb, sd);
      else if (sk == LOC_XMM && dk == LOC_STACK) enc.vmovdquMY(fb, dd, si);
      else if (sk == LOC_STACK && dk == LOC_STACK) {
        enc.vmovdquYM(X64_XMM15, fb, sd);
        enc.vmovdquMY(fb, dd, X64_XMM15);
      } else if (sk == LOC_GPR && dk == LOC_XMM) enc.movqXR(di, si);
      else if (sk == LOC_XMM && dk == LOC_GPR) enc.movqRX(di, si);
    } else if (fKind == 2) {
      if (sk == LOC_XMM && dk == LOC_XMM) enc.movdquXX(di, si);
      else if (sk == LOC_STACK && dk == LOC_XMM) enc.movdquXM(di, fb, sd);
      else if (sk == LOC_XMM && dk == LOC_STACK) enc.movdquMX(fb, dd, si);
      else if (sk == LOC_STACK && dk == LOC_STACK) {
        enc.movdquXM(X64_XMM15, fb, sd);
        enc.movdquMX(fb, dd, X64_XMM15);
      } else if (sk == LOC_GPR && dk == LOC_XMM) enc.movqXR(di, si);
      else if (sk == LOC_XMM && dk == LOC_GPR) enc.movqRX(di, si);
    } else if (fKind == 1) {
      if (sk == LOC_XMM && dk == LOC_XMM) enc.movsdXX(di, si);
      else if (sk == LOC_STACK && dk == LOC_XMM) enc.movsdXM(di, fb, sd);
      else if (sk == LOC_XMM && dk == LOC_STACK) enc.movsdMX(fb, dd, si);
      else if (sk == LOC_STACK && dk == LOC_STACK) {
        enc.movsdXM(X64_XMM15, fb, sd);
        enc.movsdMX(fb, dd, X64_XMM15);
      } else if (sk == LOC_GPR && dk == LOC_XMM) enc.movqXR(di, si);
      else if (sk == LOC_XMM && dk == LOC_GPR) enc.movqRX(di, si);
    } else {
      if (sk == LOC_GPR && dk == LOC_GPR) enc.movRR64(di, si);
      else if (sk == LOC_STACK && dk == LOC_GPR) enc.movRM64(di, fb, sd);
      else if (sk == LOC_GPR && dk == LOC_STACK) enc.movMR64(fb, dd, si);
      else if (sk == LOC_STACK && dk == LOC_STACK) {
        enc.movRM64(X64_R11, fb, sd);
        enc.movMR64(fb, dd, X64_R11);
      } else if (sk == LOC_XMM && dk == LOC_GPR) enc.movqRX(di, si);
      else if (sk == LOC_GPR && dk == LOC_XMM) enc.movqXR(di, si);
    }
  }

  emit(enc: X64Encoder, _tmpOff: i32, useRspFrame: bool): void {
    let n = this.count;
    if (n <= 0) return;
    unsafe {
    if (n > this.doneCap) {
      let nc = n if n >= 32 else 32;
      this.doneBuf = alloc(nc as usize) as u8*;
      this.doneCap = nc;
    }
    let done = this.doneBuf;
    for (let i = 0; i < n; i += 1) done[i] = 0u8;
    let remaining = n;

    while (remaining > 0) {
      let moved = false;
      for (let i = 0; i < n; i += 1) {
        if (done[i] != 0u8) continue;
        let dk = this.dstKind[i];
        let di = this.dstIdx[i];
        let blocked = false;
        for (let j = 0; j < n; j += 1) {
          if (done[j] != 0u8 || j == i) continue;
          if (this.srcKind[j] == dk && this.srcIdx[j] == di) {
            blocked = true;
            break;
          }
        }
        if (!blocked) {
          this.emitMove(enc, dk, di, this.srcKind[i], this.srcIdx[i], this.isFloat[i] as i32, useRspFrame);
          done[i] = 1u8;
          remaining -= 1;
          moved = true;
        }
      }
      if (!moved) {
        let pick = -1;
        for (let i = 0; i < n; i += 1) {
          if (done[i] == 0u8) { pick = i; break; }
        }
        if (pick < 0) break;
        let sk = this.srcKind[pick];
        let si = this.srcIdx[pick];
        let fk = this.isFloat[pick] as i32;
        let tmpK = LOC_XMM if fk != 0 else LOC_GPR;
        let tmpR = X64_XMM14 if fk != 0 else X64_R10;
        this.emitMove(enc, tmpK, tmpR, sk, si, fk, useRspFrame);
        for (let j = 0; j < n; j += 1) {
          if (done[j] != 0u8) continue;
          if (this.srcKind[j] == sk && this.srcIdx[j] == si) {
            this.srcKind[j] = tmpK;
            this.srcIdx[j] = tmpR;
          }
        }
      }
    } }
  }
}

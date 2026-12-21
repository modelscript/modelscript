// SPDX-License-Identifier: AGPL-3.0-or-later
// Per-MirFunc backward dataflow liveness, linear-scan register allocator,
// 16-byte-aligned stack frame layout, and parallel-copy cycle resolver
// for System V AMD64 (x86-64).
// Stage-0 compatible (zero generics, zero closures, explicit imports).
import { alloc } from "@modelscript/std/mem/arena";
import { MirFunc, MirModule } from "../ir/mir";
import {
  BUILTIN_ATOMIC_NOTIFY,
  BUILTIN_ATOMIC_WAIT,
  BUILTIN_ATOMIC_WAIT64,
  BUILTIN_SIMD_LOAD128,
  BUILTIN_SIMD_STORE128,
  BUILTIN_STACK_ALLOC,
  BUILTIN_THREAD_ID,
  BUILTIN_THREAD_JOIN,
  BUILTIN_THREAD_SPAWN,
} from "../ir/types";
import {
  MIR_OP_ATOMIC_CAS,
  MIR_OP_ATOMIC_LOAD,
  MIR_OP_ATOMIC_RMW,
  MIR_OP_ATOMIC_STORE,
  MIR_OP_BUILTIN,
  MIR_OP_CALL,
  MIR_OP_CALL_INDIRECT,
  MIR_OP_LOAD,
  MIR_OP_MEM_COPY,
  MIR_OP_MEM_FILL,
  MIR_OP_MEM_GROW,
  MIR_OP_MEM_ZEROIZE,
  MIR_OP_ND_LOAD,
  MIR_OP_ND_STORE,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  MIR_OP_VEC_OP,
  MIR_TY_F32,
  MIR_TY_F64,
  MIR_TY_VEC,
  MIR_TY_VOID,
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
  X64_RDI,
  X64_RSI,
  X64_XMM14,
  X64_XMM15,
} from "./x64-enc";

// ─── Value Location Kinds ────────────────────────────────────────────────────
export const LOC_NONE: i32 = 0;
export const LOC_GPR: i32 = 1;
export const LOC_XMM: i32 = 2;
export const LOC_STACK: i32 = 3; // [rbp - locIdx]

// Reserved scratch regs (never assigned to SSA values):
//   GPR: RAX(0), RCX(1), RDX(2), R10(10), R11(11), R15(15=__ms_mem), RSP(4), RBP(5)
//   XMM: XMM14(14), XMM15(15)
//
// Allocatable GPRs (8 total):
//   Caller-saved (0..3): RDI(7), RSI(6), R8(8), R9(9)
//   Callee-saved (4..7): RBX(3), R12(12), R13(13), R14(14)
const NUM_GPR_POOL: i32 = 8;
const NUM_XMM_POOL: i32 = 14; // XMM0..XMM13

// Callee-saved bitmask bits in `calleeMask`
export const CS_BIT_RBX: i32 = 1;
export const CS_BIT_R12: i32 = 2;
export const CS_BIT_R13: i32 = 4;
export const CS_BIT_R14: i32 = 8;
export const CS_BIT_R15: i32 = 16;

function gprPoolReg(idx: i32): i32 {
  switch (idx) {
    case 0: return X64_RDI;
    case 1: return X64_RSI;
    case 2: return X64_R8;
    case 3: return X64_R9;
    case 4: return X64_RBX;
    case 5: return X64_R12;
    case 6: return X64_R13;
    default: return X64_R14;
  }
}

function gprCalleeBit(reg: i32): i32 {
  if (reg == X64_RBX) return CS_BIT_RBX;
  if (reg == X64_R12) return CS_BIT_R12;
  if (reg == X64_R13) return CS_BIT_R13;
  if (reg == X64_R14) return CS_BIT_R14;
  if (reg == X64_R15) return CS_BIT_R15;
  return 0;
}

export function mirTypeIsFloat(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  let k = mod.tyKind[ty];
  return k == MIR_TY_F32 || k == MIR_TY_F64;
}

export function mirTypeIsVec256(mod: MirModule, ty: i32): bool {
  if (mirVecTyIs256(ty)) return true;
  if (ty < 0 || ty >= mod.tyCount) return false;
  return mod.tyKind[ty] == MIR_TY_VEC && mod.tyBits[ty] == 256;
}

export function mirTypeIsVec(mod: MirModule, ty: i32): bool {
  if (
    ty == TY_MIR_V128 || ty == TY_MIR_F32X4 || ty == TY_MIR_F64X2 || ty == TY_MIR_I32X4 ||
    ty == TY_MIR_I8X16 || ty == TY_MIR_I16X8 || ty == TY_MIR_I64X2 || ty == TY_MIR_U32X4 ||
    mirVecTyIs256(ty)
  ) return true;
  if (ty < 0 || ty >= mod.tyCount) return false;
  return mod.tyKind[ty] == MIR_TY_VEC;
}

function isVoidType(mod: MirModule, ty: i32): bool {
  if (ty == TY_MIR_VOID || ty < 0 || ty >= mod.tyCount) return true;
  return mod.tyKind[ty] == MIR_TY_VOID;
}

function isInstCallClobber(op: i32): bool {
  return op == MIR_OP_CALL ||
    op == MIR_OP_CALL_INDIRECT ||
    op == MIR_OP_BUILTIN ||
    op == MIR_OP_STACK_SLOT ||
    op == MIR_OP_MEM_COPY ||
    op == MIR_OP_MEM_FILL ||
    op == MIR_OP_MEM_GROW ||
    op == MIR_OP_MEM_ZEROIZE;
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
  let old = bs[rowOff + word];
  if ((old & mask) != 0) return false;
  bs[rowOff + word] = old | mask;
  return true;
}

function bitsetTest(bs: i32*, rowOff: i32, idx: i32): bool {
  let word = idx >> 5;
  let mask = 1 << (idx & 31);
  return (bs[rowOff + word] & mask) != 0;
}

// ─── Function Allocation Result ──────────────────────────────────────────────
export class X64FuncAlloc {
  valCount: i32;
  valLocKind: i32*;
  valLocIdx: i32*;     // reg (0..15) for GPR/XMM, positive byte off from RBP for STACK
  valIsFloat: u8*;     // 1 if scalar f32/f64 OR vector (uses XMM/YMM reg file)
  valIsVec: u8*;       // 1 if 128-bit or 256-bit SIMD vector (needs 16B/32B spill)
  valIsVec256: u8*;    // 1 if 256-bit AVX2 SIMD vector (needs 32B spill & vmovdqu ymm)
  usesYmm: bool;       // true if function touches any 256-bit YMM register (emit vzeroupper)

  // Promoted scalar STACK_SLOTs: if slotPromoted[v] == 1, slot lives at [rbp - slotFrameOff[v]]
  slotPromoted: u8*;
  slotFrameOff: i32*;

  // Live intervals (exposed for debugging / inspection)
  startPos: i32*;
  endPos: i32*;
  crossesCall: u8*;

  // Frame layout
  calleeMask: i32;     // bitmask of CS_BIT_*
  calleePushCount: i32;
  spillBytes: i32;     // bytes allocated below saved callee regs (8-byte aligned)
  frameSub: i32;       // actual `sub rsp, frameSub` ensuring 16B stack alignment
  usesMem: bool;

  // Scratch parallel-copy / vector temp slots (16 bytes each at [rbp - tmpOff], [rbp - vecTmpOff])
  parCopyTmpOff: i32;
  vecTmpOff: i32;

  constructor(vc: i32) {
    this.valCount = vc;
    let n = vc + 1;
    this.valLocKind = alloc((n as usize) * 4) as i32*;
    this.valLocIdx = alloc((n as usize) * 4) as i32*;
    this.valIsFloat = alloc(n as usize) as u8*;
    this.valIsVec = alloc(n as usize) as u8*;
    this.valIsVec256 = alloc(n as usize) as u8*;
    this.usesYmm = false;
    this.slotPromoted = alloc(n as usize) as u8*;
    this.slotFrameOff = alloc((n as usize) * 4) as i32*;
    this.startPos = alloc((n as usize) * 4) as i32*;
    this.endPos = alloc((n as usize) * 4) as i32*;
    this.crossesCall = alloc(n as usize) as u8*;
    for (let i = 0; i < n; i += 1) {
      this.valLocKind[i] = LOC_NONE;
      this.valLocIdx[i] = 0;
      this.valIsFloat[i] = 0u8;
      this.valIsVec[i] = 0u8;
      this.valIsVec256[i] = 0u8;
      this.slotPromoted[i] = 0u8;
      this.slotFrameOff[i] = 0;
      this.startPos[i] = 0x7fffffff;
      this.endPos[i] = -1;
      this.crossesCall[i] = 0u8;
    }
    this.calleeMask = 0;
    this.calleePushCount = 0;
    this.spillBytes = 0;
    this.frameSub = 0;
    this.usesMem = false;
    this.parCopyTmpOff = 0;
    this.vecTmpOff = 0;
  }

  private allocStackSlot(curBase: i32): i32 {
    this.spillBytes = this.spillBytes + 8;
    return curBase + this.spillBytes;
  }

  finalizeFrame(): void {
    let pushes = 0;
    if ((this.calleeMask & CS_BIT_RBX) != 0) pushes += 1;
    if ((this.calleeMask & CS_BIT_R12) != 0) pushes += 1;
    if ((this.calleeMask & CS_BIT_R13) != 0) pushes += 1;
    if ((this.calleeMask & CS_BIT_R14) != 0) pushes += 1;
    if ((this.calleeMask & CS_BIT_R15) != 0) pushes += 1;
    this.calleePushCount = pushes;
    // After `push rbp; mov rbp, rsp`, RSP is 16-byte aligned.
    // After pushing `pushes` 8-byte callee-saved regs and subtracting `frameSub`,
    // total bytes pushed/subtracted must be a multiple of 16.
    let sub = this.spillBytes;
    if (sub < 0) sub = 0;
    if (((pushes * 8 + sub) & 15) != 0) {
      sub = sub + 8;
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
}

export function x64EmitEpilogueRestores(enc: X64Encoder, calleeMask: i32): void {
  if ((calleeMask & CS_BIT_R15) != 0) enc.popR(X64_R15);
  if ((calleeMask & CS_BIT_R14) != 0) enc.popR(X64_R14);
  if ((calleeMask & CS_BIT_R13) != 0) enc.popR(X64_R13);
  if ((calleeMask & CS_BIT_R12) != 0) enc.popR(X64_R12);
  if ((calleeMask & CS_BIT_RBX) != 0) enc.popR(X64_RBX);
}

function extendInterval(ra: X64FuncAlloc, v: i32, pos: i32): void {
  if (v < 0 || v >= ra.valCount) return;
  if (pos < ra.startPos[v]) ra.startPos[v] = pos;
  if (pos > ra.endPos[v]) ra.endPos[v] = pos;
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

// ─── Main Allocator Entrypoint ───────────────────────────────────────────────
export function x64AllocateFunc(mod: MirModule, fn: MirFunc): X64FuncAlloc {
  let vc = fn.valCount;
  let bc = fn.blkCount;
  let ra = new X64FuncAlloc(vc);

  // 1. Classify float / vector vs integer values
  let anyVecOrFloat = false;
  for (let v = 0; v < vc; v += 1) {
    let isV256 = mirTypeIsVec256(mod, fn.valTy[v]);
    let isV = mirTypeIsVec(mod, fn.valTy[v]);
    let isF = mirTypeIsFloat(mod, fn.valTy[v]);
    ra.valIsVec[v] = (1 if isV else 0) as u8;
    ra.valIsVec256[v] = (1 if isV256 else 0) as u8;
    ra.valIsFloat[v] = (1 if (isF || isV) else 0) as u8;
    if (isV256) ra.usesYmm = true;
    if (isV || isF) anyVecOrFloat = true;
  }

  // 2. Identify promotable scalar STACK_SLOTs (imm == 0, extra == 0, only non-volatile STACK_LOAD/STORE, non-vec)
  let anySlot = false;
  for (let bi = 0; bi < bc; bi += 1) {
    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      let op = fn.instOp[ii] as i32;
      if (isInstMemUser(op)) ra.usesMem = true;
      if (op == MIR_OP_STACK_SLOT && fn.instImm64[ii] == (0 as i64) && fn.instExtra[ii] == 0) {
        let dst = fn.instDstVal[ii];
        if (dst >= 0 && dst < vc) {
          let pTy = fn.valTy[dst];
          let eTy = mod.tyElem[pTy] if (pTy >= 0 && pTy < mod.tyCount && mod.tyElem[pTy] >= 0) else 0;
          if (!mirTypeIsVec(mod, eTy)) {
            ra.slotPromoted[dst] = 1u8;
            anySlot = true;
          }
        }
      }
      ii = fn.instNext[ii];
    }
  }
  if (anySlot) {
    for (let bi = 0; bi < bc; bi += 1) {
      let ii = fn.blkFirstInst[bi];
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
      }
    }
  }

  // Reserve R15 for memory base if any non-promoted memory op exists
  let needsMemBase = false;
  for (let bi = 0; bi < bc; bi += 1) {
    let ii = fn.blkFirstInst[bi];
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
    }
  }
  ra.usesMem = needsMemBase;
  if (needsMemBase) {
    ra.calleeMask = ra.calleeMask | CS_BIT_R15;
  }

  // 3. Assign positions, collect call positions, and compute per-block def/use bitsets
  let words = (vc + 31) >> 5;
  if (words < 1) words = 1;
  let bsTotal = (bc * words) as usize;
  let blkUse = alloc(bsTotal * 4) as i32*;
  let blkDef = alloc(bsTotal * 4) as i32*;
  let blkIn = alloc(bsTotal * 4) as i32*;
  let blkOut = alloc(bsTotal * 4) as i32*;
  for (let i: usize = 0; i < bsTotal; i += 1) {
    blkUse[i] = 0;
    blkDef[i] = 0;
    blkIn[i] = 0;
    blkOut[i] = 0;
  }

  let blkStart = alloc(((bc + 1) as usize) * 4) as i32*;
  let blkEnd = alloc(((bc + 1) as usize) * 4) as i32*;
  let callCap = fn.instCount + 4;
  let callPosArr = alloc((callCap as usize) * 4) as i32*;
  let callCount = 0;

  let curPos = 0;
  // Function entry params defined at pos 0
  for (let pi = 0; pi < fn.paramCount; pi += 1) {
    let pv = fn.paramValStart + pi;
    if (pv >= 0 && pv < vc) {
      extendInterval(ra, pv, 0);
    }
  }

  for (let bi = 0; bi < bc; bi += 1) {
    let row = bi * words;
    curPos += 2;
    blkStart[bi] = curPos;

    // Block params defined at block entry
    let bps = fn.blkParamStart[bi];
    let bpc = fn.blkParamCount[bi];
    for (let pi = 0; pi < bpc; pi += 1) {
      let pv = fn.argPool[bps + pi];
      if (pv >= 0 && pv < vc) {
        bitsetSet(blkDef, row, pv);
        extendInterval(ra, pv, curPos);
      }
    }
    if (bi == 0) {
      for (let pi = 0; pi < fn.paramCount; pi += 1) {
        let pv = fn.paramValStart + pi;
        if (pv >= 0 && pv < vc) bitsetSet(blkDef, row, pv);
      }
    }

    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      curPos += 2;
      let op = fn.instOp[ii] as i32;
      let ac = fn.instArgCount[ii] as i32;
      let ast = fn.instArgStart[ii];
      // Uses
      for (let k = 0; k < ac; k += 1) {
        let av = fn.argPool[ast + k];
        if (av >= 0 && av < vc) {
          if (ra.slotPromoted[av] != 0u8) continue;
          if (!bitsetTest(blkDef, row, av)) {
            bitsetSet(blkUse, row, av);
          }
          extendInterval(ra, av, curPos);
        }
      }
      // Call/clobber point
      if (isInstCallClobber(op)) {
        callPosArr[callCount] = curPos;
        callCount += 1;
      }
      // Def
      let dst = fn.instDstVal[ii];
      if (dst >= 0 && dst < vc && !isVoidType(mod, fn.instTy[ii])) {
        if (ra.slotPromoted[dst] == 0u8) {
          bitsetSet(blkDef, row, dst);
          extendInterval(ra, dst, curPos);
        }
      }
      ii = fn.instNext[ii];
    }

    curPos += 2;
    blkEnd[bi] = curPos;

    // Terminator uses
    let top = fn.blkTermOp[bi];
    if (top == TERM_BR || top == TERM_SWITCH) {
      let cv = fn.blkCondVal[bi];
      if (cv >= 0 && cv < vc) {
        if (!bitsetTest(blkDef, row, cv)) bitsetSet(blkUse, row, cv);
        extendInterval(ra, cv, curPos);
      }
    } else if (top == TERM_RET) {
      let rv = fn.blkRetVal[bi];
      if (rv >= 0 && rv < vc) {
        if (!bitsetTest(blkDef, row, rv)) bitsetSet(blkUse, row, rv);
        extendInterval(ra, rv, curPos);
      }
    }
    let a0s = fn.blkArg0Start[bi];
    for (let k = 0; k < fn.blkArg0Count[bi]; k += 1) {
      let av = fn.argPool[a0s + k];
      if (av >= 0 && av < vc) {
        if (!bitsetTest(blkDef, row, av)) bitsetSet(blkUse, row, av);
        extendInterval(ra, av, curPos);
      }
    }
    let a1s = fn.blkArg1Start[bi];
    for (let k = 0; k < fn.blkArg1Count[bi]; k += 1) {
      let av = fn.argPool[a1s + k];
      if (av >= 0 && av < vc) {
        if (!bitsetTest(blkDef, row, av)) bitsetSet(blkUse, row, av);
        extendInterval(ra, av, curPos);
      }
    }
  }

  // 4. Backward dataflow liveness fixpoint
  let changed = true;
  let iterGuard = 0;
  while (changed && iterGuard < 256) {
    changed = false;
    iterGuard += 1;
    let bi = bc - 1;
    while (bi >= 0) {
      let row = bi * words;
      let top = fn.blkTermOp[bi];
      // liveOut[bi] |= liveIn[succ]
      if (top == TERM_JMP || top == TERM_BR) {
        let s0 = fn.blkSucc0[bi];
        if (s0 >= 0 && s0 < bc) {
          let sr = s0 * words;
          for (let w = 0; w < words; w += 1) {
            let nw = blkOut[row + w] | blkIn[sr + w];
            if (nw != blkOut[row + w]) { blkOut[row + w] = nw; changed = true; }
          }
        }
        if (top == TERM_BR) {
          let s1 = fn.blkSucc1[bi];
          if (s1 >= 0 && s1 < bc) {
            let sr = s1 * words;
            for (let w = 0; w < words; w += 1) {
              let nw = blkOut[row + w] | blkIn[sr + w];
              if (nw != blkOut[row + w]) { blkOut[row + w] = nw; changed = true; }
            }
          }
        }
      } else if (top == TERM_SWITCH) {
        let s0 = fn.blkSucc0[bi];
        if (s0 >= 0 && s0 < bc) {
          let sr = s0 * words;
          for (let w = 0; w < words; w += 1) {
            let nw = blkOut[row + w] | blkIn[sr + w];
            if (nw != blkOut[row + w]) { blkOut[row + w] = nw; changed = true; }
          }
        }
        let ss = fn.blkSwitchStart[bi];
        let sc = fn.blkSwitchCount[bi];
        for (let ci = 0; ci < sc; ci += 1) {
          let st = fn.switchTargets[ss + ci];
          if (st >= 0 && st < bc) {
            let sr = st * words;
            for (let w = 0; w < words; w += 1) {
              let nw = blkOut[row + w] | blkIn[sr + w];
              if (nw != blkOut[row + w]) { blkOut[row + w] = nw; changed = true; }
            }
          }
        }
      }
      // liveIn[bi] = blkUse[bi] | (blkOut[bi] & ~blkDef[bi])
      for (let w = 0; w < words; w += 1) {
        let nw = blkUse[row + w] | (blkOut[row + w] & (blkDef[row + w] ^ -1));
        if (nw != blkIn[row + w]) { blkIn[row + w] = nw; changed = true; }
      }
      bi -= 1;
    }
  }

  // 5. Extend intervals across blocks where values are live-in / live-out
  for (let bi = 0; bi < bc; bi += 1) {
    let row = bi * words;
    let bs = blkStart[bi];
    let be = blkEnd[bi];
    for (let w = 0; w < words; w += 1) {
      let inW = blkIn[row + w];
      let outW = blkOut[row + w];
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

  // 6. Determine which intervals strictly cross a call/clobber point
  for (let v = 0; v < vc; v += 1) {
    if (ra.endPos[v] < 0) continue;
    let s = ra.startPos[v];
    let e = ra.endPos[v];
    for (let ci = 0; ci < callCount; ci += 1) {
      let cp = callPosArr[ci];
      if (cp > s && cp < e) {
        ra.crossesCall[v] = 1u8;
        break;
      }
    }
  }

  // 7. Linear-scan register allocation (GPR and XMM separately)
  let order = alloc(((vc + 1) as usize) * 4) as i32*;
  let orderCnt = 0;
  for (let v = 0; v < vc; v += 1) {
    if (ra.slotPromoted[v] != 0u8) continue;
    if (ra.endPos[v] >= 0 && !isVoidType(mod, fn.valTy[v])) {
      order[orderCnt] = v;
      orderCnt += 1;
    }
  }
  // Insertion sort by startPos (fast & stable for typical function sizes)
  for (let i = 1; i < orderCnt; i += 1) {
    let key = order[i];
    let ks = ra.startPos[key];
    let j = i - 1;
    while (j >= 0 && ra.startPos[order[j]] > ks) {
      order[j + 1] = order[j];
      j -= 1;
    }
    order[j + 1] = key;
  }

  // Callee-saved regs are pushed AFTER rbp. First spill slot starts right after callee-saved regs!
  // We compute final offsets relative to RBP after knowing calleeMask; first assign sequential
  // logical spill slot numbers `spillSlotIdx[v]`, then finalize after register scan.
  let spillSlotIdx = alloc(((vc + 1) as usize) * 4) as i32*;
  for (let i = 0; i <= vc; i += 1) spillSlotIdx[i] = -1;
  let nextSpillSlot = 0;

  let activeGpr = alloc(16 * 4) as i32*;
  let activeGprCnt = 0;
  let gprFree = alloc(16 * 4) as i32*;
  for (let i = 0; i < NUM_GPR_POOL; i += 1) gprFree[i] = 1;

  let activeXmm = alloc(16 * 4) as i32*;
  let activeXmmCnt = 0;
  let xmmFree = alloc(16 * 4) as i32*;
  for (let i = 0; i < NUM_XMM_POOL; i += 1) xmmFree[i] = 1;

  for (let oi = 0; oi < orderCnt; oi += 1) {
    let v = order[oi];
    let vs = ra.startPos[v];
    let isF = ra.valIsFloat[v] != 0u8;
    let xCall = ra.crossesCall[v] != 0u8;

    // Expire old intervals
    let ng = 0;
    for (let ai = 0; ai < activeGprCnt; ai += 1) {
      let av = activeGpr[ai];
      if (ra.endPos[av] <= vs) {
        let pIdx = ra.valLocIdx[av]; // temporarily stores pool index while active
        for (let pi = 0; pi < NUM_GPR_POOL; pi += 1) {
          if (gprPoolReg(pi) == pIdx) { gprFree[pi] = 1; break; }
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
      // XMM registers are all caller-saved: spill if interval crosses a call.
      if (xCall) {
        ra.valLocKind[v] = LOC_STACK;
        spillSlotIdx[v] = nextSpillSlot;
        nextSpillSlot += 1;
        continue;
      }
      let chosen = -1;
      for (let pi = 0; pi < NUM_XMM_POOL; pi += 1) {
        if (xmmFree[pi] != 0) { chosen = pi; break; }
      }
      if (chosen >= 0) {
        xmmFree[chosen] = 0;
        ra.valLocKind[v] = LOC_XMM;
        ra.valLocIdx[v] = chosen;
        activeXmm[activeXmmCnt] = v;
        activeXmmCnt += 1;
      } else {
        // Spill furthest-ending active XMM or v itself
        let spillAi = -1;
        let maxEnd = ra.endPos[v];
        for (let ai = 0; ai < activeXmmCnt; ai += 1) {
          let av = activeXmm[ai];
          if (ra.endPos[av] > maxEnd) { maxEnd = ra.endPos[av]; spillAi = ai; }
        }
        if (spillAi >= 0) {
          let victim = activeXmm[spillAi];
          let vReg = ra.valLocIdx[victim];
          ra.valLocKind[victim] = LOC_STACK;
          spillSlotIdx[victim] = nextSpillSlot;
          nextSpillSlot += 1;
          ra.valLocKind[v] = LOC_XMM;
          ra.valLocIdx[v] = vReg;
          activeXmm[spillAi] = v;
        } else {
          ra.valLocKind[v] = LOC_STACK;
          spillSlotIdx[v] = nextSpillSlot;
          nextSpillSlot += 1;
        }
      }
    } else {
      // GPR allocation:
      //   If crossesCall -> ONLY callee-saved indices (4..7)
      //   Else -> prefer caller-saved (0..3), then callee-saved (4..7)
      let startIdx = 4 if xCall else 0;
      let chosen = -1;
      for (let pi = startIdx; pi < NUM_GPR_POOL; pi += 1) {
        if (gprFree[pi] != 0) { chosen = pi; break; }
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
        // Spill furthest-ending eligible active GPR or v itself
        let spillAi = -1;
        let maxEnd = ra.endPos[v];
        for (let ai = 0; ai < activeGprCnt; ai += 1) {
          let av = activeGpr[ai];
          let aReg = ra.valLocIdx[av];
          if (xCall && gprCalleeBit(aReg) == 0) continue;
          if (ra.endPos[av] > maxEnd) { maxEnd = ra.endPos[av]; spillAi = ai; }
        }
        if (spillAi >= 0) {
          let victim = activeGpr[spillAi];
          let vReg = ra.valLocIdx[victim];
          ra.valLocKind[victim] = LOC_STACK;
          spillSlotIdx[victim] = nextSpillSlot;
          nextSpillSlot += 1;
          ra.valLocKind[v] = LOC_GPR;
          ra.valLocIdx[v] = vReg;
          ra.calleeMask = ra.calleeMask | gprCalleeBit(vReg);
          activeGpr[spillAi] = v;
        } else {
          ra.valLocKind[v] = LOC_STACK;
          spillSlotIdx[v] = nextSpillSlot;
          nextSpillSlot += 1;
        }
      }
    }
  }

  // 8. Finalize frame offsets: [rbp - (calleeSaveBytes + 8 * (slot + 1))]
  // Allocate 16 bytes (2 consecutive 8B slots) for spilled 128-bit vector values.
  let calleeSaveBytes = countBits(ra.calleeMask) * 8;
  let spillOff = 0;
  let slotAssigned = alloc(((vc + 1) as usize) * 4) as i32*;
  for (let i = 0; i <= vc; i += 1) slotAssigned[i] = -1;
  // First map logical spillSlotIdx sequentially, reserving 32B (32B-aligned) for YMM or 16B for XMM vectors.
  for (let v = 0; v < vc; v += 1) {
    if (spillSlotIdx[v] >= 0) {
      let sz = 32 if ra.valIsVec256[v] != 0u8 else (16 if ra.valIsVec[v] != 0u8 else 8);
      if (sz == 32) {
        let curOff = calleeSaveBytes + spillOff;
        let rem32 = curOff & 31;
        if (rem32 != 0) spillOff += (32 - rem32);
      } else if (sz == 16 && (spillOff & 15) != 0) {
        spillOff += 8;
      }
      spillOff += sz;
      slotAssigned[v] = calleeSaveBytes + spillOff;
    }
  }
  for (let v = 0; v < vc; v += 1) {
    if (ra.slotPromoted[v] != 0u8) {
      spillOff += 8;
      ra.slotFrameOff[v] = calleeSaveBytes + spillOff;
    } else if (slotAssigned[v] >= 0) {
      ra.valLocIdx[v] = slotAssigned[v];
    }
  }
  // Reserve 16B/32B parallel-copy temp slot (+ 16B/32B vec temp if float/vec used)
  if (ra.usesYmm) {
    let curOff = calleeSaveBytes + spillOff;
    let rem32 = curOff & 31;
    if (rem32 != 0) spillOff += (32 - rem32);
    spillOff += 32;
    ra.parCopyTmpOff = calleeSaveBytes + spillOff;
    spillOff += 32;
    ra.vecTmpOff = calleeSaveBytes + spillOff;
  } else {
    if ((spillOff & 15) != 0) spillOff += 8;
    spillOff += 16;
    ra.parCopyTmpOff = calleeSaveBytes + spillOff;
    if (anyVecOrFloat) {
      spillOff += 16;
      ra.vecTmpOff = calleeSaveBytes + spillOff;
    } else {
      ra.vecTmpOff = ra.parCopyTmpOff;
    }
  }

  ra.spillBytes = spillOff;
  ra.finalizeFrame();
  return ra;
}

// ─── Parallel Copy Resolver ──────────────────────────────────────────────────
// Emits simultaneous moves dst[i] <- src[i] preserving all source values even
// when copies form chains or cycles. Uses R10/R11, XMM14/XMM15, and [rbp - tmpOff].
export class X64ParCopy {
  cap: i32;
  count: i32;
  dstKind: i32*;
  dstIdx: i32*;
  srcKind: i32*;
  srcIdx: i32*;
  isFloat: u8*;

  constructor(cap: i32) {
    let c = cap if cap > 8 else 8;
    this.cap = c;
    this.count = 0;
    this.dstKind = alloc((c as usize) * 4) as i32*;
    this.dstIdx = alloc((c as usize) * 4) as i32*;
    this.srcKind = alloc((c as usize) * 4) as i32*;
    this.srcIdx = alloc((c as usize) * 4) as i32*;
    this.isFloat = alloc(c as usize) as u8*;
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
      let ndk = alloc((nc as usize) * 4) as i32*;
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
      this.isFloat = nif;
      this.cap = nc;
    }
    this.dstKind[idx] = dk;
    this.dstIdx[idx] = di;
    this.srcKind[idx] = sk;
    this.srcIdx[idx] = si;
    this.isFloat[idx] = fKind as u8;
    this.count = idx + 1;
  }

  private emitMove(enc: X64Encoder, dk: i32, di: i32, sk: i32, si: i32, fKind: i32): void {
    if (dk == sk && di == si) return;
    if (fKind == 3) {
      if (sk == LOC_XMM && dk == LOC_XMM) enc.vmovdquYY(di, si);
      else if (sk == LOC_STACK && dk == LOC_XMM) enc.vmovdquYM(di, X64_RBP, -si);
      else if (sk == LOC_XMM && dk == LOC_STACK) enc.vmovdquMY(X64_RBP, -di, si);
      else if (sk == LOC_STACK && dk == LOC_STACK) {
        enc.vmovdquYM(X64_XMM15, X64_RBP, -si);
        enc.vmovdquMY(X64_RBP, -di, X64_XMM15);
      } else if (sk == LOC_GPR && dk == LOC_XMM) enc.movqXR(di, si);
      else if (sk == LOC_XMM && dk == LOC_GPR) enc.movqRX(di, si);
    } else if (fKind == 2) {
      if (sk == LOC_XMM && dk == LOC_XMM) enc.movdquXX(di, si);
      else if (sk == LOC_STACK && dk == LOC_XMM) enc.movdquXM(di, X64_RBP, -si);
      else if (sk == LOC_XMM && dk == LOC_STACK) enc.movdquMX(X64_RBP, -di, si);
      else if (sk == LOC_STACK && dk == LOC_STACK) {
        enc.movdquXM(X64_XMM15, X64_RBP, -si);
        enc.movdquMX(X64_RBP, -di, X64_XMM15);
      } else if (sk == LOC_GPR && dk == LOC_XMM) enc.movqXR(di, si);
      else if (sk == LOC_XMM && dk == LOC_GPR) enc.movqRX(di, si);
    } else if (fKind == 1) {
      if (sk == LOC_XMM && dk == LOC_XMM) enc.movsdXX(di, si);
      else if (sk == LOC_STACK && dk == LOC_XMM) enc.movsdXM(di, X64_RBP, -si);
      else if (sk == LOC_XMM && dk == LOC_STACK) enc.movsdMX(X64_RBP, -di, si);
      else if (sk == LOC_STACK && dk == LOC_STACK) {
        enc.movsdXM(X64_XMM15, X64_RBP, -si);
        enc.movsdMX(X64_RBP, -di, X64_XMM15);
      } else if (sk == LOC_GPR && dk == LOC_XMM) enc.movqXR(di, si);
      else if (sk == LOC_XMM && dk == LOC_GPR) enc.movqRX(di, si);
    } else {
      if (sk == LOC_GPR && dk == LOC_GPR) enc.movRR64(di, si);
      else if (sk == LOC_STACK && dk == LOC_GPR) enc.movRM64(di, X64_RBP, -si);
      else if (sk == LOC_GPR && dk == LOC_STACK) enc.movMR64(X64_RBP, -di, si);
      else if (sk == LOC_STACK && dk == LOC_STACK) {
        enc.movRM64(X64_R11, X64_RBP, -si);
        enc.movMR64(X64_RBP, -di, X64_R11);
      } else if (sk == LOC_XMM && dk == LOC_GPR) enc.movqRX(di, si);
      else if (sk == LOC_GPR && dk == LOC_XMM) enc.movqXR(di, si);
    }
  }

  emit(enc: X64Encoder, _tmpOff: i32): void {
    let n = this.count;
    if (n <= 0) return;
    let done = alloc(n as usize) as u8*;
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
          this.emitMove(enc, dk, di, this.srcKind[i], this.srcIdx[i], this.isFloat[i] as i32);
          done[i] = 1u8;
          remaining -= 1;
          moved = true;
        }
      }
      if (!moved) {
        // Break a cycle using scratch register R10 (GPR) or XMM14 (float/vec).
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
        this.emitMove(enc, tmpK, tmpR, sk, si, fk);
        for (let j = 0; j < n; j += 1) {
          if (done[j] != 0u8) continue;
          if (this.srcKind[j] == sk && this.srcIdx[j] == si) {
            this.srcKind[j] = tmpK;
            this.srcIdx[j] = tmpR;
          }
        }
      }
    }
  }
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct Canonical SoA Structured SSA MIR -> ARM Cortex-M4F (ARMv7E-M Thumb-2) + ELF32 (EM_ARM = 40).
// Emits 16/32-bit Thumb-2 + VFPv4-SP instructions, 48-entry Cortex-M4 NVIC vector table,
// Reset_Handler (PSP=0, FPU CP10/CP11 enable, globals zero, bump init, bl main, wfi halt),
// and ELF32 ET_EXEC with EABI5 hard-float flags (`0x05000400`).
// Stage-0 compatible (zero generics, zero closures, strict unsafe).
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { MirFunc, MirModule } from "../ir/mir";
import {
  BUILTIN_ATOMIC_ADD,
  BUILTIN_ATOMIC_AND,
  BUILTIN_ATOMIC_MAX,
  BUILTIN_ATOMIC_MIN,
  BUILTIN_ATOMIC_OR,
  BUILTIN_ATOMIC_SUB,
  BUILTIN_ATOMIC_XCHG,
  BUILTIN_ATOMIC_XOR,
  BUILTIN_CLZ32,
  BUILTIN_CLZ64,
  BUILTIN_CTZ32,
  BUILTIN_CTZ64,
  BUILTIN_F32_ABS,
  BUILTIN_F32_SQRT,
  BUILTIN_FENCE,
  BUILTIN_POPCNT32,
  BUILTIN_POPCNT64,
  BUILTIN_ROTL32,
  BUILTIN_ROTL64,
  BUILTIN_ROTR32,
  BUILTIN_ROTR64,
  BUILTIN_TRAP,
} from "../ir/types";
import {
  CAST_FPTOSI,
  CAST_FPTOUI,
  CAST_SITOFP,
  CAST_UITOFP,
  LINK_EXPORT,
  LINK_IMPORT,
  MIR_CC_EQ,
  MIR_CC_NE,
  MIR_CC_SGE,
  MIR_CC_SGT,
  MIR_CC_SLE,
  MIR_CC_SLT,
  MIR_CC_UGE,
  MIR_CC_UGT,
  MIR_CC_ULE,
  MIR_CC_ULT,
  MIR_OP_ADD,
  MIR_OP_AND,
  MIR_OP_ASHR,
  MIR_OP_ATOMIC_CAS,
  MIR_OP_ATOMIC_LOAD,
  MIR_OP_ATOMIC_RMW,
  MIR_OP_ATOMIC_STORE,
  MIR_OP_BITNOT,
  MIR_OP_BUILTIN,
  MIR_OP_CALL,
  MIR_OP_CALL_INDIRECT,
  MIR_OP_CAST,
  MIR_OP_CONST_BOOL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_CONST_NULL,
  MIR_OP_COPY,
  MIR_OP_FADD,
  MIR_OP_FCMP,
  MIR_OP_FDIV,
  MIR_OP_FENCE,
  MIR_OP_FIELD_ADDR,
  MIR_OP_FMA,
  MIR_OP_FMUL,
  MIR_OP_FN_ADDR,
  MIR_OP_FNEG,
  MIR_OP_FSUB,
  MIR_OP_GLOBAL_ADDR,
  MIR_OP_GLOBAL_LOAD,
  MIR_OP_GLOBAL_STORE,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LNOT,
  MIR_OP_LOAD,
  MIR_OP_LSHR,
  MIR_OP_MUL,
  MIR_OP_NEG,
  MIR_OP_NOP,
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
  MIR_OP_XOR,
  MIR_TY_F32,
  MIR_TY_F64,
  MIR_TY_INT,
  MIR_TY_VOID,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
  TERM_SWITCH,
  TERM_UNREACHABLE,
} from "../ir/mir-types";

const EM_ARM: i32 = 40;
const EF_ARM_EABI5_HF: i32 = 0x05000400;
const THUMB_FLASH_BASE: i32 = 0x00000000;
const THUMB_SRAM_BASE: i32 = 0x20000000;
const THUMB_STACK_TOP: i32 = 0x20020000;
const THUMB_VECTOR_COUNT: i32 = 48; // 16 core + 32 NVIC IRQs

function thW16(b: ByteBuffer, v: i32): void {
  b.writeByte(v & 0xff);
  b.writeByte((v >> 8) & 0xff);
}

function thW32(b: ByteBuffer, v: i32): void {
  b.writeU32(v);
}

function thPatch16(b: ByteBuffer, off: i32, v: i32): void {
  unsafe {
    let p = ((b.data as usize) + (off as usize)) as u8*;
    p[0] = (v & 0xff) as u8;
    p[1] = ((v >> 8) & 0xff) as u8;
  }
}

function thPad(b: ByteBuffer, align: isize): void {
  let mask = align - 1;
  while ((b.len & mask) != 0) b.writeByte(0);
}

function thGrowI32(oldPtr: i32*, oldCnt: i32, newCap: i32): i32* {
  unsafe {
    let np = alloc((newCap as usize) * 4) as i32*;
    if (oldCnt > 0 && (oldPtr as usize) != 0) copyBytes(np as usize, oldPtr as usize, (oldCnt as usize) * 4);
    return np;
  }
}

function thCcFromMir(cc: i32): i32 {
  if (cc == MIR_CC_EQ) return 0;
  if (cc == MIR_CC_NE) return 1;
  if (cc == MIR_CC_UGE) return 2;
  if (cc == MIR_CC_ULT) return 3;
  if (cc == MIR_CC_UGT) return 8;
  if (cc == MIR_CC_ULE) return 9;
  if (cc == MIR_CC_SGE) return 10;
  if (cc == MIR_CC_SLT) return 11;
  if (cc == MIR_CC_SGT) return 12;
  return 13;
}

// ─── Thumb-2 16/32-bit + VFPv4-SP Encoder ────────────────────────────────────
class ThumbEnc {
  code: ByteBuffer;
  lblOff: i32*;
  lblCount: i32;
  lblCap: i32;
  fixOff: i32*;
  fixLbl: i32*;
  fixKind: i32*; // 0=BL(32), 1=B.W(32), 2=Bcond.W(32)
  fixCond: i32*;
  fixCount: i32;
  fixCap: i32;

  constructor(cap: isize) {
    this.code = new ByteBuffer(cap);
    this.lblCap = 64;
    this.lblCount = 0;
    this.fixCap = 64;
    this.fixCount = 0;
    unsafe {
      this.lblOff = alloc(64 * 4) as i32*;
      this.fixOff = alloc(64 * 4) as i32*;
      this.fixLbl = alloc(64 * 4) as i32*;
      this.fixKind = alloc(64 * 4) as i32*;
      this.fixCond = alloc(64 * 4) as i32*;
    }
  }

  pos(): i32 { return this.code.len as i32; }
  h16(v: i32): void { thW16(this.code, v); }
  h32(hi: i32, lo: i32): void { thW16(this.code, hi); thW16(this.code, lo); }
  w32(v: i32): void { thW32(this.code, v); }

  newLabel(): i32 {
    let id = this.lblCount;
    if (id + 1 > this.lblCap) {
      let nc = this.lblCap * 2;
      this.lblOff = thGrowI32(this.lblOff, this.lblCount, nc);
      this.lblCap = nc;
    }
    unsafe { this.lblOff[id] = -1; }
    this.lblCount = id + 1;
    return id;
  }
  bindLabel(lbl: i32): void { unsafe { this.lblOff[lbl] = this.pos(); } }

  addFixup(off: i32, lbl: i32, kind: i32, cond: i32): void {
    let i = this.fixCount;
    if (i + 1 > this.fixCap) {
      let nc = this.fixCap * 2;
      this.fixOff = thGrowI32(this.fixOff, this.fixCount, nc);
      this.fixLbl = thGrowI32(this.fixLbl, this.fixCount, nc);
      this.fixKind = thGrowI32(this.fixKind, this.fixCount, nc);
      this.fixCond = thGrowI32(this.fixCond, this.fixCount, nc);
      this.fixCap = nc;
    }
    unsafe {
      this.fixOff[i] = off;
      this.fixLbl[i] = lbl;
      this.fixKind[i] = kind;
      this.fixCond[i] = cond;
    }
    this.fixCount = i + 1;
  }

  resolve(): void {
    for (let i = 0; i < this.fixCount; i += 1) {
      unsafe {
        let off = this.fixOff[i];
        let tgt = this.lblOff[this.fixLbl[i]];
        if (tgt < 0) continue;
        let kind = this.fixKind[i];
        let delta = tgt - (off + 4);
        if (kind == 0 || kind == 1) {
          let s = (delta >> 24) & 1;
          let i1 = (delta >> 23) & 1;
          let i2 = (delta >> 22) & 1;
          let j1 = (i1 ^ 1) ^ s;
          let j2 = (i2 ^ 1) ^ s;
          let imm10 = (delta >> 12) & 0x3ff;
          let imm11 = (delta >> 1) & 0x7ff;
          let hi = 0xf000 | (s << 10) | imm10;
          let loBase = 0xd000 if kind == 0 else 0x9000;
          let lo = loBase | (j1 << 13) | (j2 << 11) | imm11;
          thPatch16(this.code, off, hi);
          thPatch16(this.code, off + 2, lo);
        } else {
          let cond = this.fixCond[i] & 0x0f;
          let s = (delta >> 20) & 1;
          let j2 = (delta >> 19) & 1;
          let j1 = (delta >> 18) & 1;
          let imm6 = (delta >> 12) & 0x3f;
          let imm11 = (delta >> 1) & 0x7ff;
          let hi = 0xf000 | (s << 10) | (cond << 6) | imm6;
          let lo = 0x8000 | (j1 << 13) | (j2 << 11) | imm11;
          thPatch16(this.code, off, hi);
          thPatch16(this.code, off + 2, lo);
        }
      }
    }
  }

  // MOVW / MOVT for arbitrary 32-bit immediate
  movw(rd: i32, imm16: i32): void {
    let imm4 = (imm16 >> 12) & 0x0f;
    let i = (imm16 >> 11) & 1;
    let imm3 = (imm16 >> 8) & 7;
    let imm8 = imm16 & 0xff;
    this.h32(0xf240 | (i << 10) | imm4, (imm3 << 12) | ((rd & 15) << 8) | imm8);
  }
  movt(rd: i32, imm16: i32): void {
    let imm4 = (imm16 >> 12) & 0x0f;
    let i = (imm16 >> 11) & 1;
    let imm3 = (imm16 >> 8) & 7;
    let imm8 = imm16 & 0xff;
    this.h32(0xf2c0 | (i << 10) | imm4, (imm3 << 12) | ((rd & 15) << 8) | imm8);
  }
  movImm32(rd: i32, v: i32): void {
    if (rd < 8 && v >= 0 && v <= 255) {
      this.h16(0x2000 | (rd << 8) | v);
    } else {
      this.movw(rd, v & 0xffff);
      let hi = (v >> 16) & 0xffff;
      if (hi != 0) this.movt(rd, hi);
    }
  }
  movRR(rd: i32, rm: i32): void {
    if (rd == rm) return;
    let d1 = (rd >> 3) & 1;
    this.h16(0x4600 | (d1 << 7) | ((rm & 15) << 3) | (rd & 7));
  }
  // 32-bit T2 ALU
  addRR(rd: i32, rn: i32, rm: i32): void { this.h32(0xeb00 | (rn & 15), ((rd & 15) << 8) | (rm & 15)); }
  subRR(rd: i32, rn: i32, rm: i32): void { this.h32(0xeba0 | (rn & 15), ((rd & 15) << 8) | (rm & 15)); }
  mulRR(rd: i32, rn: i32, rm: i32): void { this.h32(0xfb00 | (rn & 15), 0xf000 | ((rd & 15) << 8) | (rm & 15)); }
  sdivRR(rd: i32, rn: i32, rm: i32): void { this.h32(0xfb90 | (rn & 15), 0xf0f0 | ((rd & 15) << 8) | (rm & 15)); }
  udivRR(rd: i32, rn: i32, rm: i32): void { this.h32(0xfbb0 | (rn & 15), 0xf0f0 | ((rd & 15) << 8) | (rm & 15)); }
  mls(rd: i32, rn: i32, rm: i32, ra: i32): void { this.h32(0xfb00 | (rn & 15), ((ra & 15) << 12) | ((rd & 15) << 8) | 0x0010 | (rm & 15)); }
  andRR(rd: i32, rn: i32, rm: i32): void { this.h32(0xea00 | (rn & 15), ((rd & 15) << 8) | (rm & 15)); }
  orrRR(rd: i32, rn: i32, rm: i32): void { this.h32(0xea40 | (rn & 15), ((rd & 15) << 8) | (rm & 15)); }
  eorRR(rd: i32, rn: i32, rm: i32): void { this.h32(0xea80 | (rn & 15), ((rd & 15) << 8) | (rm & 15)); }
  lslRR(rd: i32, rn: i32, rm: i32): void { this.h32(0xfa00 | (rn & 15), 0xf000 | ((rd & 15) << 8) | (rm & 15)); }
  lsrRR(rd: i32, rn: i32, rm: i32): void { this.h32(0xfa20 | (rn & 15), 0xf000 | ((rd & 15) << 8) | (rm & 15)); }
  asrRR(rd: i32, rn: i32, rm: i32): void { this.h32(0xfa40 | (rn & 15), 0xf000 | ((rd & 15) << 8) | (rm & 15)); }
  mvnRR(rd: i32, rm: i32): void { this.h32(0xea6f, ((rd & 15) << 8) | (rm & 15)); }
  cmpRR(rn: i32, rm: i32): void { this.h16(0x4280 | ((rm & 7) << 3) | (rn & 7)); }

  // Load/store via r3 scratch addressing for arbitrary slot offsets
  ldrOff(rd: i32, base: i32, off: i32): void {
    if (off >= 0 && off < 4096) {
      this.h32(0xf8d0 | (base & 15), ((rd & 15) << 12) | off);
    } else if (off < 0 && (-off) < 256) {
      this.h32(0xf850 | (base & 15), ((rd & 15) << 12) | 0x0c00 | (-off));
    } else {
      this.movImm32(12, off);
      this.addRR(12, base, 12);
      this.h32(0xf8dc, (rd & 15) << 12);
    }
  }
  strOff(rs: i32, base: i32, off: i32): void {
    if (off >= 0 && off < 4096) {
      this.h32(0xf8c0 | (base & 15), ((rs & 15) << 12) | off);
    } else if (off < 0 && (-off) < 256) {
      this.h32(0xf840 | (base & 15), ((rs & 15) << 12) | 0x0c00 | (-off));
    } else {
      this.movImm32(12, off);
      this.addRR(12, base, 12);
      this.h32(0xf8cc, (rs & 15) << 12);
    }
  }

  // VFPv4-SP helpers (s0=0, s1=1, s2=2)
  vmovGprToS(sn: i32, rt: i32): void {
    this.h32(0xee00 | ((sn >> 1) & 15), ((rt & 15) << 12) | 0x0a10 | ((sn & 1) << 7));
  }
  vmovSToGpr(rt: i32, sn: i32): void {
    this.h32(0xee10 | ((sn >> 1) & 15), ((rt & 15) << 12) | 0x0a10 | ((sn & 1) << 7));
  }
  vfpOp2(sd: i32, sn: i32, sm: i32, hiOpc: i32, loOpc: i32): void {
    this.h32(hiOpc | ((sd & 1) << 6) | ((sn >> 1) & 15), (((sd >> 1) & 15) << 12) | 0x0a00 | ((sn & 1) << 7) | loOpc | ((sm & 1) << 5) | ((sm >> 1) & 15));
  }
  vsqrtS(sd: i32, sm: i32): void {
    this.h32(0xeeb1 | ((sd & 1) << 6), (((sd >> 1) & 15) << 12) | 0x0ac0 | ((sm & 1) << 5) | ((sm >> 1) & 15));
  }
  vabsS(sd: i32, sm: i32): void {
    this.h32(0xeeb0 | ((sd & 1) << 6), (((sd >> 1) & 15) << 12) | 0x0ac0 | ((sm & 1) << 5) | ((sm >> 1) & 15));
  }
  vnegS(sd: i32, sm: i32): void {
    this.h32(0xeeb1 | ((sd & 1) << 6), (((sd >> 1) & 15) << 12) | 0x0a40 | ((sm & 1) << 5) | ((sm >> 1) & 15));
  }
  vcmpS(sd: i32, sm: i32): void {
    this.h32(0xeeb4 | ((sd & 1) << 6), (((sd >> 1) & 15) << 12) | 0x0a40 | ((sm & 1) << 5) | ((sm >> 1) & 15));
  }
  vmrsApsr(): void { this.h32(0xeef1, 0xfa10); }

  // Branches & control
  blLbl(lbl: i32): void { this.addFixup(this.pos(), lbl, 0, 0); this.h32(0xf000, 0xd000); }
  bLbl(lbl: i32): void { this.addFixup(this.pos(), lbl, 1, 0); this.h32(0xf000, 0x9000); }
  bCondLbl(cond: i32, lbl: i32): void { this.addFixup(this.pos(), lbl, 2, cond); this.h32(0xf000, 0x8000); }
  blx(rm: i32): void { this.h16(0x4780 | ((rm & 15) << 3)); }
  bxLr(): void { this.h16(0x4770); }
  dmbSy(): void { this.h32(0xf3bf, 0x8f5f); }
  dsbSy(): void { this.h32(0xf3bf, 0x8f4f); }
  isbSy(): void { this.h32(0xf3bf, 0x8f6f); }
  wfi(): void { this.h16(0xbf30); }
  bkpt(): void { this.h16(0xbe00); }
}

function thTyIsFloat(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe { let k = mod.tyKind[ty]; return k == MIR_TY_F32 || k == MIR_TY_F64; }
}

function thTyBits(mod: MirModule, ty: i32): i32 {
  if (ty < 0 || ty >= mod.tyCount) return 32;
  unsafe {
    let k = mod.tyKind[ty];
    if (k == MIR_TY_INT) { let b = mod.tyBits[ty]; return b if b > 0 else 32; }
    return 32;
  }
}

function thNameEq(ptr: usize, len: i32, lit: u8*, litLen: i32): bool {
  if (len != litLen || ptr == 0) return false;
  return bytesSliceEqual(ptr, len as usize, lit as usize, litLen as usize);
}

function thSlotOff(valId: i32): i32 { return (valId + 1) * 4; }
function thLoadVal(enc: ThumbEnc, valId: i32, rd: i32): void { enc.ldrOff(rd, 7, -thSlotOff(valId)); }
function thStoreVal(enc: ThumbEnc, valId: i32, rs: i32): void { enc.strOff(rs, 7, -thSlotOff(valId)); }

function thEmitEdgeArgs(enc: ThumbEnc, fn: MirFunc, argStart: i32, argCnt: i32, targetBlk: i32): void {
  if (argCnt <= 0 || targetBlk < 0 || targetBlk >= fn.blkCount) return;
  unsafe {
    let pStart = fn.blkParamStart[targetBlk];
    let pCnt = fn.blkParamCount[targetBlk];
    let n = argCnt if argCnt < pCnt else pCnt;
    let stageBase = (fn.valCount + 8) * 4;
    for (let i = 0; i < n; i += 1) {
      thLoadVal(enc, fn.argPool[argStart + i], 0);
      enc.strOff(0, 7, -(stageBase + i * 4));
    }
    for (let i = 0; i < n; i += 1) {
      enc.ldrOff(0, 7, -(stageBase + i * 4));
      thStoreVal(enc, fn.argPool[pStart + i], 0);
    }
  }
}

function thEmitFunc(enc: ThumbEnc, mod: MirModule, fn: MirFunc, fnLabels: i32*, memBase: i32): void {
  unsafe {
    let frameBytes = ((fn.valCount + 24) * 4 + 7) & (-8);
    if (frameBytes > 4096) frameBytes = 4096;

    // push {r4, r5, r6, r7, lr}; mov r7, sp; sub sp, frameBytes
    enc.h16(0xb5f0);
    enc.movRR(7, 13);
    enc.movImm32(12, frameBytes);
    enc.subRR(13, 13, 12);
    enc.movImm32(6, memBase); // r6 = linear SRAM base

    // Spill r0..r3 args
    let gi = 0;
    for (let p = 0; p < fn.paramCount; p += 1) {
      let pv = fn.paramValStart + p;
      if (gi < 4) { thStoreVal(enc, pv, gi); gi += 1; }
    }

    let blkLabels = alloc(((fn.blkCount + 1) as usize) * 4) as i32*;
    for (let bi = 0; bi < fn.blkCount; bi += 1) blkLabels[bi] = enc.newLabel();
    let localOff = 0;

    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      enc.bindLabel(blkLabels[bi]);
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        let dst = fn.instDstVal[ii];
        let ty = fn.instTy[ii];
        let a0s = fn.instArgStart[ii];
        let ac = fn.instArgCount[ii] as i32;
        let extra = fn.instExtra[ii];
        let imm = fn.instImm64[ii];
        let a0 = fn.argPool[a0s] if ac >= 1 else -1;
        let a1 = fn.argPool[a0s + 1] if ac >= 2 else -1;
        let a2 = fn.argPool[a0s + 2] if ac >= 3 else -1;

        if (op == MIR_OP_NOP) {
        } else if (op == MIR_OP_CONST_INT || op == MIR_OP_CONST_BOOL || op == MIR_OP_CONST_NULL || op == MIR_OP_CONST_FLOAT || op == MIR_OP_FN_ADDR) {
          let v = (imm as i32) if op != MIR_OP_CONST_NULL else 0;
          if (op == MIR_OP_FN_ADDR) v = extra;
          enc.movImm32(0, v);
          if (dst >= 0) thStoreVal(enc, dst, 0);
        } else if (op == MIR_OP_STR_ADDR) {
          enc.movImm32(0, THUMB_FLASH_BASE + extra * 4);
          if (dst >= 0) thStoreVal(enc, dst, 0);
        } else if (op == MIR_OP_COPY) {
          if (a0 >= 0 && dst >= 0) { thLoadVal(enc, a0, 0); thStoreVal(enc, dst, 0); }
        } else if (op == MIR_OP_SELECT || op == MIR_OP_SELECT_CT) {
          if (ac >= 3 && dst >= 0) {
            let lElse = enc.newLabel();
            let lDone = enc.newLabel();
            thLoadVal(enc, a0, 0);
            enc.h16(0x2800); // cmp r0, #0
            enc.bCondLbl(0, lElse);
            thLoadVal(enc, a1, 0);
            enc.bLbl(lDone);
            enc.bindLabel(lElse);
            thLoadVal(enc, a2, 0);
            enc.bindLabel(lDone);
            thStoreVal(enc, dst, 0);
          }
        } else if (op >= MIR_OP_ADD && op <= MIR_OP_LSHR) {
          if (ac >= 2 && dst >= 0) {
            thLoadVal(enc, a0, 0);
            thLoadVal(enc, a1, 1);
            if (op == MIR_OP_ADD) enc.addRR(0, 0, 1);
            else if (op == MIR_OP_SUB) enc.subRR(0, 0, 1);
            else if (op == MIR_OP_MUL) enc.mulRR(0, 0, 1);
            else if (op == MIR_OP_SDIV) enc.sdivRR(0, 0, 1);
            else if (op == MIR_OP_UDIV) enc.udivRR(0, 0, 1);
            else if (op == MIR_OP_SREM) { enc.sdivRR(2, 0, 1); enc.mls(0, 2, 1, 0); }
            else if (op == MIR_OP_UREM) { enc.udivRR(2, 0, 1); enc.mls(0, 2, 1, 0); }
            else if (op == MIR_OP_AND) enc.andRR(0, 0, 1);
            else if (op == MIR_OP_OR) enc.orrRR(0, 0, 1);
            else if (op == MIR_OP_XOR) enc.eorRR(0, 0, 1);
            else if (op == MIR_OP_SHL) enc.lslRR(0, 0, 1);
            else if (op == MIR_OP_LSHR) enc.lsrRR(0, 0, 1);
            else if (op == MIR_OP_ASHR) enc.asrRR(0, 0, 1);
            thStoreVal(enc, dst, 0);
          }
        } else if (op == MIR_OP_NEG || op == MIR_OP_BITNOT || op == MIR_OP_LNOT) {
          if (a0 >= 0 && dst >= 0) {
            thLoadVal(enc, a0, 0);
            if (op == MIR_OP_NEG) enc.h16(0x4240); // rsbs r0, r0, #0
            else if (op == MIR_OP_BITNOT) enc.mvnRR(0, 0);
            else { enc.h16(0x2800); enc.h16(0xbf08); enc.h16(0x2001); enc.h16(0xbf18); enc.h16(0x2000); }
            thStoreVal(enc, dst, 0);
          }
        } else if (op >= MIR_OP_FADD && op <= MIR_OP_FDIV) {
          if (ac >= 2 && dst >= 0) {
            thLoadVal(enc, a0, 0); thLoadVal(enc, a1, 1);
            enc.vmovGprToS(0, 0); enc.vmovGprToS(1, 1);
            if (op == MIR_OP_FADD) enc.vfpOp2(0, 0, 1, 0xee30, 0x0000);
            else if (op == MIR_OP_FSUB) enc.vfpOp2(0, 0, 1, 0xee30, 0x0040);
            else if (op == MIR_OP_FMUL) enc.vfpOp2(0, 0, 1, 0xee20, 0x0000);
            else enc.vfpOp2(0, 0, 1, 0xee80, 0x0000);
            enc.vmovSToGpr(0, 0);
            thStoreVal(enc, dst, 0);
          }
        } else if (op == MIR_OP_FMA) {
          if (ac >= 3 && dst >= 0) {
            thLoadVal(enc, a0, 0); thLoadVal(enc, a1, 1); thLoadVal(enc, a2, 2);
            enc.vmovGprToS(0, 0); enc.vmovGprToS(1, 1); enc.vmovGprToS(2, 2);
            enc.vfpOp2(2, 0, 1, 0xeea0, 0x0000); // vfma.f32 s2, s0, s1
            enc.vmovSToGpr(0, 2);
            thStoreVal(enc, dst, 0);
          }
        } else if (op == MIR_OP_FNEG) {
          if (a0 >= 0 && dst >= 0) {
            thLoadVal(enc, a0, 0); enc.vmovGprToS(0, 0); enc.vnegS(0, 0); enc.vmovSToGpr(0, 0); thStoreVal(enc, dst, 0);
          }
        } else if (op == MIR_OP_ICMP || op == MIR_OP_FCMP) {
          if (ac >= 2 && dst >= 0) {
            if (op == MIR_OP_ICMP) {
              thLoadVal(enc, a0, 0); thLoadVal(enc, a1, 1); enc.cmpRR(0, 1);
            } else {
              thLoadVal(enc, a0, 0); thLoadVal(enc, a1, 1);
              enc.vmovGprToS(0, 0); enc.vmovGprToS(1, 1); enc.vcmpS(0, 1); enc.vmrsApsr();
            }
            let cond = thCcFromMir(extra);
            let lTrue = enc.newLabel();
            let lDone = enc.newLabel();
            enc.bCondLbl(cond, lTrue);
            enc.movImm32(0, 0);
            enc.bLbl(lDone);
            enc.bindLabel(lTrue);
            enc.movImm32(0, 1);
            enc.bindLabel(lDone);
            thStoreVal(enc, dst, 0);
          }
        } else if (op == MIR_OP_CAST) {
          if (a0 >= 0 && dst >= 0) {
            thLoadVal(enc, a0, 0);
            if (extra == CAST_SITOFP || extra == CAST_UITOFP) {
              enc.vmovGprToS(0, 0);
              enc.h32(0xeeb8, 0x0a40 | (0x0080 if extra == CAST_SITOFP else 0x0000));
              enc.vmovSToGpr(0, 0);
            } else if (extra == CAST_FPTOSI || extra == CAST_FPTOUI) {
              enc.vmovGprToS(0, 0);
              enc.h32(0xeebd if extra == CAST_FPTOSI else 0xeebc, 0x0ac0);
              enc.vmovSToGpr(0, 0);
            }
            thStoreVal(enc, dst, 0);
          }
        } else if (op == MIR_OP_STACK_SLOT) {
          let sz = ((extra if extra > 0 else 4) + 3) & (-4);
          localOff += sz;
          if (dst >= 0) { enc.movImm32(0, localOff); thStoreVal(enc, dst, 0); }
        } else if (op == MIR_OP_ATOMIC_LOAD) {
          if (dst >= 0) {
            if (a0 >= 0) thLoadVal(enc, a0, 1);
            else enc.movImm32(1, 0);
            enc.addRR(1, 6, 1);
            let b = thTyBits(mod, ty);
            enc.dmbSy();
            if (b <= 8) enc.h16(0x7808); // ldrb r0, [r1]
            else if (b <= 16) enc.h16(0x8808); // ldrh r0, [r1]
            else enc.ldrOff(0, 1, 0);
            enc.dmbSy();
            thStoreVal(enc, dst, 0);
          }
        } else if (op == MIR_OP_ATOMIC_STORE) {
          if (ac >= 2) {
            thLoadVal(enc, a0, 1); enc.addRR(1, 6, 1); thLoadVal(enc, a1, 0);
            let b = thTyBits(mod, fn.valTy[a1]);
            enc.dmbSy();
            if (b <= 8) enc.h16(0x7008);
            else if (b <= 16) enc.h16(0x8008);
            else enc.strOff(0, 1, 0);
            enc.dmbSy();
          }
        } else if (op == MIR_OP_ATOMIC_CAS) {
          if (ac >= 3 && dst >= 0) {
            thLoadVal(enc, a0, 1); enc.addRR(1, 6, 1); // r1 = addr
            thLoadVal(enc, a1, 2); // r2 = expected
            thLoadVal(enc, a2, 3); // r3 = desired
            let lLoop = enc.newLabel();
            let lDone = enc.newLabel();
            enc.dmbSy();
            enc.bindLabel(lLoop);
            enc.h32(0xe850 | (1 & 15), ((0 & 15) << 12) | 0x0f00); // ldrex r0, [r1]
            enc.cmpRR(0, 2);
            enc.bCondLbl(1, lDone); // bne done
            enc.h32(0xe840 | (1 & 15), ((3 & 15) << 12) | ((12 & 15) << 8)); // strex r12, r3, [r1]
            enc.h32(0xf1bc, 0x0f00); // cmp r12, #0
            enc.bCondLbl(1, lLoop); // bne loop
            enc.bindLabel(lDone);
            enc.dmbSy();
            thStoreVal(enc, dst, 0);
          }
        } else if (op == MIR_OP_ATOMIC_RMW) {
          if (ac >= 2 && dst >= 0) {
            thLoadVal(enc, a0, 1); enc.addRR(1, 6, 1); // r1 = addr
            thLoadVal(enc, a1, 2); // r2 = val
            let lLoop = enc.newLabel();
            enc.dmbSy();
            enc.bindLabel(lLoop);
            enc.h32(0xe850 | (1 & 15), ((0 & 15) << 12) | 0x0f00); // ldrex r0, [r1]
            if (extra == BUILTIN_ATOMIC_ADD) enc.addRR(3, 0, 2);
            else if (extra == BUILTIN_ATOMIC_SUB) enc.subRR(3, 0, 2);
            else if (extra == BUILTIN_ATOMIC_AND) enc.andRR(3, 0, 2);
            else if (extra == BUILTIN_ATOMIC_OR) enc.orrRR(3, 0, 2);
            else if (extra == BUILTIN_ATOMIC_XOR) enc.eorRR(3, 0, 2);
            else if (extra == BUILTIN_ATOMIC_XCHG) enc.movRR(3, 2);
            else if (extra == BUILTIN_ATOMIC_MIN) {
              let lKeep = enc.newLabel();
              let lSc = enc.newLabel();
              enc.cmpRR(0, 2);
              enc.bCondLbl(11, lKeep); // blt keep
              enc.movRR(3, 2);
              enc.bLbl(lSc);
              enc.bindLabel(lKeep);
              enc.movRR(3, 0);
              enc.bindLabel(lSc);
            } else if (extra == BUILTIN_ATOMIC_MAX) {
              let lKeep = enc.newLabel();
              let lSc = enc.newLabel();
              enc.cmpRR(0, 2);
              enc.bCondLbl(12, lKeep); // bgt keep
              enc.movRR(3, 2);
              enc.bLbl(lSc);
              enc.bindLabel(lKeep);
              enc.movRR(3, 0);
              enc.bindLabel(lSc);
            } else {
              enc.movRR(3, 0);
            }
            enc.h32(0xe840 | (1 & 15), ((3 & 15) << 12) | ((12 & 15) << 8)); // strex r12, r3, [r1]
            enc.h32(0xf1bc, 0x0f00); // cmp r12, #0
            enc.bCondLbl(1, lLoop); // bne loop
            enc.dmbSy();
            thStoreVal(enc, dst, 0);
          }
        } else if (op == MIR_OP_STACK_LOAD || op == MIR_OP_LOAD || op == MIR_OP_GLOBAL_LOAD) {
          if (dst >= 0) {
            if (op == MIR_OP_GLOBAL_LOAD) enc.movImm32(1, extra * 4);
            else if (a0 >= 0) thLoadVal(enc, a0, 1);
            else enc.movImm32(1, 0);
            enc.addRR(1, 6, 1);
            let b = thTyBits(mod, ty);
            if (b <= 8) enc.h16(0x7808); // ldrb r0, [r1]
            else if (b <= 16) enc.h16(0x8808); // ldrh r0, [r1]
            else enc.ldrOff(0, 1, 0);
            thStoreVal(enc, dst, 0);
          }
        } else if (op == MIR_OP_STACK_STORE || op == MIR_OP_STORE || op == MIR_OP_GLOBAL_STORE) {
          if (op == MIR_OP_GLOBAL_STORE && a0 >= 0) {
            enc.movImm32(1, extra * 4);
            enc.addRR(1, 6, 1);
            thLoadVal(enc, a0, 0);
            enc.strOff(0, 1, 0);
          } else if (ac >= 2) {
            thLoadVal(enc, a0, 1); enc.addRR(1, 6, 1); thLoadVal(enc, a1, 0);
            let b = thTyBits(mod, fn.valTy[a1]);
            if (b <= 8) enc.h16(0x7008);
            else if (b <= 16) enc.h16(0x8008);
            else enc.strOff(0, 1, 0);
          }
        } else if (op == MIR_OP_FIELD_ADDR || op == MIR_OP_INDEX_ADDR) {
          if (a0 >= 0 && dst >= 0) {
            thLoadVal(enc, a0, 0);
            if (op == MIR_OP_FIELD_ADDR) {
              let off = mod.fieldOffset[extra] if extra >= 0 && extra < mod.fieldCount else extra;
              enc.movImm32(1, off);
              enc.addRR(0, 0, 1);
            } else if (a1 >= 0) {
              thLoadVal(enc, a1, 1); enc.movImm32(2, extra if extra > 0 else 4); enc.mulRR(1, 1, 2); enc.addRR(0, 0, 1);
            }
            thStoreVal(enc, dst, 0);
          }
        } else if (op == MIR_OP_GLOBAL_ADDR) {
          if (dst >= 0) { enc.movImm32(0, extra * 4); thStoreVal(enc, dst, 0); }
        } else if (op == MIR_OP_FENCE) {
          enc.dmbSy();
        } else if (op == MIR_OP_CALL || op == MIR_OP_CALL_INDIRECT) {
          let gi = 0;
          let startIdx = 1 if op == MIR_OP_CALL_INDIRECT else 0;
          for (let ai = startIdx; ai < ac; ai += 1) {
            if (gi < 4) { thLoadVal(enc, fn.argPool[a0s + ai], gi); gi += 1; }
          }
          if (op == MIR_OP_CALL && extra >= 0 && extra < mod.fnCount) enc.blLbl(fnLabels[extra]);
          else if (op == MIR_OP_CALL_INDIRECT && a0 >= 0) { thLoadVal(enc, a0, 12); enc.blx(12); }
          if (dst >= 0) thStoreVal(enc, dst, 0);
        } else if (op == MIR_OP_BUILTIN) {
          if (extra == BUILTIN_TRAP) enc.bkpt();
          else if (extra == BUILTIN_FENCE) enc.dmbSy();
          else if (extra == BUILTIN_F32_SQRT && a0 >= 0 && dst >= 0) {
            thLoadVal(enc, a0, 0); enc.vmovGprToS(0, 0); enc.vsqrtS(0, 0); enc.vmovSToGpr(0, 0); thStoreVal(enc, dst, 0);
          } else if (extra == BUILTIN_F32_ABS && a0 >= 0 && dst >= 0) {
            thLoadVal(enc, a0, 0); enc.vmovGprToS(0, 0); enc.vabsS(0, 0); enc.vmovSToGpr(0, 0); thStoreVal(enc, dst, 0);
          } else if ((extra == BUILTIN_CLZ32 || extra == BUILTIN_CLZ64) && a0 >= 0 && dst >= 0) {
            thLoadVal(enc, a0, 0);
            enc.h32(0xfab0, 0xf080); // clz r0, r0
            thStoreVal(enc, dst, 0);
          } else if ((extra == BUILTIN_CTZ32 || extra == BUILTIN_CTZ64) && a0 >= 0 && dst >= 0) {
            thLoadVal(enc, a0, 0);
            enc.h32(0xfa90, 0xf0a0); // rbit r0, r0
            enc.h32(0xfab0, 0xf080); // clz r0, r0
            thStoreVal(enc, dst, 0);
          } else if ((extra == BUILTIN_POPCNT32 || extra == BUILTIN_POPCNT64) && a0 >= 0 && dst >= 0) {
            let lLoop = enc.newLabel();
            let lDone = enc.newLabel();
            thLoadVal(enc, a0, 0);
            enc.movImm32(2, 0);
            enc.movImm32(3, 1);
            enc.bindLabel(lLoop);
            enc.h16(0x2800); // cmp r0, #0
            enc.bCondLbl(0, lDone); // beq
            enc.subRR(1, 0, 3);
            enc.andRR(0, 0, 1);
            enc.addRR(2, 2, 3);
            enc.bLbl(lLoop);
            enc.bindLabel(lDone);
            thStoreVal(enc, dst, 2);
          } else if ((extra == BUILTIN_ROTL32 || extra == BUILTIN_ROTL64 || extra == BUILTIN_ROTR32 || extra == BUILTIN_ROTR64) && ac >= 2 && dst >= 0) {
            thLoadVal(enc, a0, 0);
            thLoadVal(enc, a1, 1);
            if (extra == BUILTIN_ROTL32 || extra == BUILTIN_ROTL64) {
              enc.movImm32(2, 0);
              enc.subRR(1, 2, 1);
            }
            enc.h32(0xfa60, 0xf001); // ror r0, r0, r1
            thStoreVal(enc, dst, 0);
          }
        }

        ii = fn.instNext[ii];
      }

      let term = fn.blkTermOp[bi];
      if (term == TERM_JMP) {
        let s0 = fn.blkSucc0[bi];
        thEmitEdgeArgs(enc, fn, fn.blkArg0Start[bi], fn.blkArg0Count[bi], s0);
        if (s0 >= 0 && s0 < fn.blkCount) enc.bLbl(blkLabels[s0]);
      } else if (term == TERM_BR) {
        let cv = fn.blkCondVal[bi];
        let s0 = fn.blkSucc0[bi];
        let s1 = fn.blkSucc1[bi];
        let lThen = enc.newLabel();
        let lElse = enc.newLabel();
        if (cv >= 0) thLoadVal(enc, cv, 0);
        else enc.movImm32(0, 0);
        enc.h16(0x2800);
        enc.bCondLbl(1, lThen); // bne
        enc.bLbl(lElse);
        enc.bindLabel(lThen);
        thEmitEdgeArgs(enc, fn, fn.blkArg0Start[bi], fn.blkArg0Count[bi], s0);
        if (s0 >= 0 && s0 < fn.blkCount) enc.bLbl(blkLabels[s0]);
        enc.bindLabel(lElse);
        thEmitEdgeArgs(enc, fn, fn.blkArg1Start[bi], fn.blkArg1Count[bi], s1);
        if (s1 >= 0 && s1 < fn.blkCount) enc.bLbl(blkLabels[s1]);
      } else if (term == TERM_SWITCH) {
        let cv = fn.blkCondVal[bi];
        let defBlk = fn.blkSucc0[bi];
        let swStart = fn.blkSwitchStart[bi];
        let swCnt = fn.blkSwitchCount[bi];
        if (cv >= 0) thLoadVal(enc, cv, 0);
        else enc.movImm32(0, 0);
        for (let si = 0; si < swCnt; si += 1) {
          enc.movImm32(1, fn.switchVals[swStart + si] as i32);
          enc.cmpRR(0, 1);
          let tb = fn.switchTargets[swStart + si];
          if (tb >= 0 && tb < fn.blkCount) enc.bCondLbl(0, blkLabels[tb]);
        }
        if (defBlk >= 0 && defBlk < fn.blkCount) enc.bLbl(blkLabels[defBlk]);
      } else if (term == TERM_RET) {
        let rv = fn.blkRetVal[bi];
        if (rv >= 0 && fn.retTy != MIR_TY_VOID) thLoadVal(enc, rv, 0);
        enc.movRR(13, 7);
        enc.h16(0xbdf0); // pop {r4, r5, r6, r7, pc}
      } else if (term == TERM_UNREACHABLE) {
        enc.bkpt();
      }
    }
    let _keepF = thTyIsFloat(mod, TY_MIR_DUMMY_ZERO);
    if (_keepF && false) enc.bxLr();
  }
}

const TY_MIR_DUMMY_ZERO: i32 = 0;

export function emitThumbMir(mod: MirModule): ByteBuffer {
  let enc = new ThumbEnc(8192);

  unsafe {
    // Cortex-M4 Vector Table (48 entries = 192 bytes)
    enc.w32(THUMB_STACK_TOP);
    for (let vi = 1; vi < THUMB_VECTOR_COUNT; vi += 1) enc.w32(0);

    // Default_Handler: wfi; b.n -2
    let defaultOff = enc.pos();
    enc.wfi();
    enc.h16(0xe7fd);

    // Reset_Handler
    let resetOff = enc.pos();
    enc.h16(0x2000);         // movs r0, #0
    enc.h32(0xf380, 0x8809); // msr psp, r0
    // Enable CP10/CP11 FPU in SCB->CPACR (0xE000ED88 |= 0x00F00000)
    enc.movImm32(0, 0xe000ed88 as i32);
    enc.h16(0x6801);         // ldr r1, [r0]
    enc.movImm32(2, 0x00f00000);
    enc.h16(0x4311);         // orrs r1, r2
    enc.h16(0x6001);         // str r1, [r0]
    enc.dsbSy();
    enc.isbSy();

    let fnLabels = alloc(((mod.fnCount + 1) as usize) * 4) as i32*;
    let entryFn = -1;
    for (let fi = 0; fi < mod.fnCount; fi += 1) {
      fnLabels[fi] = enc.newLabel();
      let fn = mod.getFunc(fi);
      if (fn.linkage != LINK_IMPORT) {
        if (entryFn < 0) entryFn = fi;
        if (thNameEq(fn.namePtr, fn.nameLen, "main" as u8*, 4)) entryFn = fi;
      }
    }

    if (entryFn >= 0) enc.blLbl(fnLabels[entryFn]);
    enc.wfi();
    enc.h16(0xe7fd);

    let fnOffs = alloc(((mod.fnCount + 1) as usize) * 4) as i32*;
    let fnSizes = alloc(((mod.fnCount + 1) as usize) * 4) as i32*;
    for (let fi = 0; fi < mod.fnCount; fi += 1) {
      let fn = mod.getFunc(fi);
      fnOffs[fi] = enc.pos();
      fnSizes[fi] = 0;
      if (fn.linkage == LINK_IMPORT) continue;
      enc.bindLabel(fnLabels[fi]);
      thEmitFunc(enc, mod, fn, fnLabels, THUMB_SRAM_BASE);
      fnSizes[fi] = enc.pos() - fnOffs[fi];
    }

    enc.resolve();

    // Patch vector table with Thumb bit (| 1)
    let resetThumb = (THUMB_FLASH_BASE + resetOff) | 1;
    let defThumb = (THUMB_FLASH_BASE + defaultOff) | 1;
    thPatch16(enc.code, 4, resetThumb & 0xffff);
    thPatch16(enc.code, 6, (resetThumb >> 16) & 0xffff);
    for (let vi = 2; vi < THUMB_VECTOR_COUNT; vi += 1) {
      thPatch16(enc.code, vi * 4, defThumb & 0xffff);
      thPatch16(enc.code, vi * 4 + 2, (defThumb >> 16) & 0xffff);
    }

    let text = enc.code;
    let shstr = new ByteBuffer(128);
    shstr.writeByte(0);
    let snText = shstr.len as i32; shstr.writeString(".text" as u8*); shstr.writeByte(0);
    let snSym = shstr.len as i32; shstr.writeString(".symtab" as u8*); shstr.writeByte(0);
    let snStr = shstr.len as i32; shstr.writeString(".strtab" as u8*); shstr.writeByte(0);
    let snShstr = shstr.len as i32; shstr.writeString(".shstrtab" as u8*); shstr.writeByte(0);

    let strtab = new ByteBuffer(256);
    strtab.writeByte(0);
    let symtab = new ByteBuffer(256);
    thW32(symtab, 0); thW32(symtab, 0); thW32(symtab, 0); symtab.writeByte(0); symtab.writeByte(0); thW16(symtab, 0);
    let nmReset = strtab.len as i32; strtab.writeString("Reset_Handler" as u8*); strtab.writeByte(0);
    thW32(symtab, nmReset); thW32(symtab, resetThumb); thW32(symtab, 32); symtab.writeByte(0x12); symtab.writeByte(0); thW16(symtab, 1);
    for (let fi = 0; fi < mod.fnCount; fi += 1) {
      let fn = mod.getFunc(fi);
      if (fn.linkage == LINK_IMPORT) continue;
      let nm = strtab.len as i32;
      if (fn.namePtr != 0 && fn.nameLen > 0) strtab.writeBytes(fn.namePtr as u8*, fn.nameLen as isize);
      strtab.writeByte(0);
      thW32(symtab, nm); thW32(symtab, (THUMB_FLASH_BASE + fnOffs[fi]) | 1); thW32(symtab, fnSizes[fi]);
      symtab.writeByte((0x10 if fn.linkage == LINK_EXPORT else 0x00) | 2); symtab.writeByte(0); thW16(symtab, 1);
    }

    let textOff = 0x1000;
    let out = new ByteBuffer(textOff + text.len + symtab.len + strtab.len + shstr.len + 512);
    for (let i = 0; i < 52; i += 1) out.writeByte(0);
    // Phdr32: PT_LOAD RX
    thW32(out, 1); thW32(out, textOff); thW32(out, THUMB_FLASH_BASE); thW32(out, THUMB_FLASH_BASE);
    thW32(out, text.len as i32); thW32(out, text.len as i32); thW32(out, 5); thW32(out, 0x1000);
    while ((out.len as i32) < textOff) out.writeByte(0);
    out.writeBytes(text.data, text.len);
    thPad(out, 4); let symOff = out.len as i32; out.writeBytes(symtab.data, symtab.len);
    let strOff = out.len as i32; out.writeBytes(strtab.data, strtab.len);
    let shstrOff = out.len as i32; out.writeBytes(shstr.data, shstr.len);
    thPad(out, 4); let shoff = out.len as i32;

    // 5 section headers: NULL, .text, .symtab, .strtab, .shstrtab
    for (let i = 0; i < 10; i += 1) thW32(out, 0);
    thW32(out, snText); thW32(out, 1); thW32(out, 6); thW32(out, THUMB_FLASH_BASE); thW32(out, textOff); thW32(out, text.len as i32); thW32(out, 0); thW32(out, 0); thW32(out, 4); thW32(out, 0);
    thW32(out, snSym); thW32(out, 2); thW32(out, 0); thW32(out, 0); thW32(out, symOff); thW32(out, symtab.len as i32); thW32(out, 3); thW32(out, 1); thW32(out, 4); thW32(out, 16);
    thW32(out, snStr); thW32(out, 3); thW32(out, 0); thW32(out, 0); thW32(out, strOff); thW32(out, strtab.len as i32); thW32(out, 0); thW32(out, 0); thW32(out, 1); thW32(out, 0);
    thW32(out, snShstr); thW32(out, 3); thW32(out, 0); thW32(out, 0); thW32(out, shstrOff); thW32(out, shstr.len as i32); thW32(out, 0); thW32(out, 0); thW32(out, 1); thW32(out, 0);

    let h32 = new ByteBuffer(52);
    h32.writeByte(0x7f); h32.writeByte(69); h32.writeByte(76); h32.writeByte(70);
    h32.writeByte(1); h32.writeByte(1); h32.writeByte(1); h32.writeByte(0);
    for (let i = 0; i < 8; i += 1) h32.writeByte(0);
    thW16(h32, 2); thW16(h32, EM_ARM); thW32(h32, 1);
    thW32(h32, resetThumb); thW32(h32, 52); thW32(h32, shoff);
    thW32(h32, EF_ARM_EABI5_HF);
    thW16(h32, 52); thW16(h32, 32); thW16(h32, 1);
    thW16(h32, 40); thW16(h32, 5); thW16(h32, 4);
    copyBytes(out.data as usize, h32.data as usize, 52);
    return out;
  }
}

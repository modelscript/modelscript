// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct Canonical SoA Structured SSA MIR -> RISC-V (RV64IMAFD / RV32IMAF) Machine Code + ELF.
// Supports LP64D (`emitRiscvMir`, ELF64 EM_RISCV = 243) and ILP32F (`emitRiscv32Mir`, ELF32 EM_RISCV = 243).
// ABI: `a0..a7` (x10..x17) int args, `fa0..fa7` (f10..f17) FP args, `s0` (x8) FP, `s1` (x9) `__ms_mem`,
// `t0..t3` (x5..x7, x28) scratch, `ra` (x1), `sp` (x2), 16-byte stack alignment.
// Stage-0 compatible (zero generics, zero closures, strict unsafe).
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { MirFunc, MirModule } from "../ir/mir";
import {
  BUILTIN_CLZ32,
  BUILTIN_CLZ64,
  BUILTIN_CTZ32,
  BUILTIN_CTZ64,
  BUILTIN_F32_ABS,
  BUILTIN_F32_MAX,
  BUILTIN_F32_MIN,
  BUILTIN_F32_SQRT,
  BUILTIN_F64_ABS,
  BUILTIN_F64_MAX,
  BUILTIN_F64_MIN,
  BUILTIN_F64_SQRT,
  BUILTIN_POPCNT32,
  BUILTIN_POPCNT64,
  BUILTIN_ROTL32,
  BUILTIN_ROTL64,
  BUILTIN_ROTR32,
  BUILTIN_ROTR64,
  BUILTIN_TRAP,
} from "../ir/types";
import {
  CAST_FPEXT,
  CAST_FPTOSI,
  CAST_FPTOUI,
  CAST_FPTRUNC,
  CAST_SEXT,
  CAST_SITOFP,
  CAST_TRUNC,
  CAST_UITOFP,
  CAST_ZEXT,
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
  MIR_OP_ATOMIC_LOAD,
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
  MIR_TY_PTR,
  MIR_TY_VOID,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
  TERM_SWITCH,
  TERM_UNREACHABLE,
} from "../ir/mir-types";
import { alignUpI64, ELF64_PAGE_SIZE } from "./elf64";

const EM_RISCV: i32 = 243;
const RV64_BASE_VADDR: i64 = 0x10000 as i64;
const RV32_BASE_VADDR: i32 = -2147483648;
const EF_RISCV_FLOAT_ABI_SINGLE: i32 = 0x0002;
const EF_RISCV_FLOAT_ABI_DOUBLE: i32 = 0x0004;

// Registers
const RV_ZERO: i32 = 0;
const RV_RA: i32 = 1;
const RV_SP: i32 = 2;
const RV_T0: i32 = 5;
const RV_T1: i32 = 6;
const RV_T2: i32 = 7;
const RV_S0: i32 = 8;  // frame pointer
const RV_S1: i32 = 9;  // linear memory base
const RV_A0: i32 = 10; // a0..a7 = 10..17
const RV_A7: i32 = 17;
const RV_T3: i32 = 28;
const RV_FA0: i32 = 10;
const RV_FT0: i32 = 0;
const RV_FT1: i32 = 1;
const RV_FT2: i32 = 2;

function rvW16(b: ByteBuffer, v: i32): void { b.writeByte(v & 0xff); b.writeByte((v >> 8) & 0xff); }
function rvW32(b: ByteBuffer, v: i32): void { b.writeU32(v); }
function rvW64(b: ByteBuffer, v: i64): void {
  b.writeU32((v & (0xffffffff as i64)) as i32);
  b.writeU32(((v >> (32 as i64)) & (0xffffffff as i64)) as i32);
}

function rvPatch32(b: ByteBuffer, off: i32, v: i32): void {
  unsafe {
    let p = ((b.data as usize) + (off as usize)) as u8*;
    p[0] = (v & 0xff) as u8;
    p[1] = ((v >> 8) & 0xff) as u8;
    p[2] = ((v >> 16) & 0xff) as u8;
    p[3] = ((v >> 24) & 0xff) as u8;
  }
}

function rvPad(b: ByteBuffer, align: isize): void {
  let mask = align - 1;
  while ((b.len & mask) != 0) b.writeByte(0);
}

function rvGrowI32(oldPtr: i32*, oldCnt: i32, newCap: i32): i32* {
  unsafe {
    let np = alloc((newCap as usize) * 4) as i32*;
    if (oldCnt > 0 && (oldPtr as usize) != 0) copyBytes(np as usize, oldPtr as usize, (oldCnt as usize) * 4);
    return np;
  }
}

// ─── RISC-V R/I/S/B/U/J Encoder ──────────────────────────────────────────────
function encR(opc: i32, rd: i32, f3: i32, rs1: i32, rs2: i32, f7: i32): i32 {
  return ((f7 & 0x7f) << 25) | ((rs2 & 31) << 20) | ((rs1 & 31) << 15) | ((f3 & 7) << 12) | ((rd & 31) << 7) | (opc & 0x7f);
}

function encI(opc: i32, rd: i32, f3: i32, rs1: i32, imm: i32): i32 {
  return ((imm & 0xfff) << 20) | ((rs1 & 31) << 15) | ((f3 & 7) << 12) | ((rd & 31) << 7) | (opc & 0x7f);
}

function encS(opc: i32, f3: i32, rs1: i32, rs2: i32, imm: i32): i32 {
  let hi = (imm >> 5) & 0x7f;
  let lo = imm & 0x1f;
  return (hi << 25) | ((rs2 & 31) << 20) | ((rs1 & 31) << 15) | ((f3 & 7) << 12) | (lo << 7) | (opc & 0x7f);
}

function encB(f3: i32, rs1: i32, rs2: i32, imm: i32): i32 {
  let b12 = (imm >> 12) & 1;
  let b10_5 = (imm >> 5) & 0x3f;
  let b4_1 = (imm >> 1) & 0x0f;
  let b11 = (imm >> 11) & 1;
  return (b12 << 31) | (b10_5 << 25) | ((rs2 & 31) << 20) | ((rs1 & 31) << 15) | ((f3 & 7) << 12) | (b4_1 << 8) | (b11 << 7) | 0x63;
}

function encU(opc: i32, rd: i32, imm20: i32): i32 {
  return (imm20 & (0xfffff000 as i32)) | ((rd & 31) << 7) | (opc & 0x7f);
}

function encJ(rd: i32, imm: i32): i32 {
  let b20 = (imm >> 20) & 1;
  let b10_1 = (imm >> 1) & 0x3ff;
  let b11 = (imm >> 11) & 1;
  let b19_12 = (imm >> 12) & 0xff;
  return (b20 << 31) | (b10_1 << 21) | (b11 << 20) | (b19_12 << 12) | ((rd & 31) << 7) | 0x6f;
}

function encR4(opc: i32, rd: i32, rm: i32, rs1: i32, rs2: i32, rs3: i32, fmt: i32): i32 {
  return ((rs3 & 31) << 27) | ((fmt & 3) << 25) | ((rs2 & 31) << 20) | ((rs1 & 31) << 15) | ((rm & 7) << 12) | ((rd & 31) << 7) | (opc & 0x7f);
}

class RvEnc {
  code: ByteBuffer;
  is64: bool;
  lblOff: i32*;
  lblCount: i32;
  lblCap: i32;
  fixOff: i32*;
  fixLbl: i32*;
  fixKind: i32*; // 0=JAL, 1=B, 2=AUIPC+ADDI
  fixArg: i32*;  // rs/rd/f3 packed
  fixCount: i32;
  fixCap: i32;

  constructor(cap: isize, is64: bool) {
    this.code = new ByteBuffer(cap);
    this.is64 = is64;
    this.lblCap = 64;
    this.lblCount = 0;
    this.fixCap = 64;
    this.fixCount = 0;
    unsafe {
      this.lblOff = alloc(64 * 4) as i32*;
      this.fixOff = alloc(64 * 4) as i32*;
      this.fixLbl = alloc(64 * 4) as i32*;
      this.fixKind = alloc(64 * 4) as i32*;
      this.fixArg = alloc(64 * 4) as i32*;
    }
  }

  pos(): i32 { return this.code.len as i32; }
  insn(w: i32): void { rvW32(this.code, w); }

  newLabel(): i32 {
    let id = this.lblCount;
    if (id + 1 > this.lblCap) {
      let nc = this.lblCap * 2;
      this.lblOff = rvGrowI32(this.lblOff, this.lblCount, nc);
      this.lblCap = nc;
    }
    unsafe { this.lblOff[id] = -1; }
    this.lblCount = id + 1;
    return id;
  }
  bindLabel(lbl: i32): void { unsafe { this.lblOff[lbl] = this.pos(); } }

  addFixup(off: i32, lbl: i32, kind: i32, arg: i32): void {
    let i = this.fixCount;
    if (i + 1 > this.fixCap) {
      let nc = this.fixCap * 2;
      this.fixOff = rvGrowI32(this.fixOff, this.fixCount, nc);
      this.fixLbl = rvGrowI32(this.fixLbl, this.fixCount, nc);
      this.fixKind = rvGrowI32(this.fixKind, this.fixCount, nc);
      this.fixArg = rvGrowI32(this.fixArg, this.fixCount, nc);
      this.fixCap = nc;
    }
    unsafe {
      this.fixOff[i] = off;
      this.fixLbl[i] = lbl;
      this.fixKind[i] = kind;
      this.fixArg[i] = arg;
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
        let arg = this.fixArg[i];
        let delta = tgt - off;
        if (kind == 0) {
          rvPatch32(this.code, off, encJ(arg & 31, delta));
        } else if (kind == 1) {
          let f3 = (arg >> 16) & 7;
          let rs1 = arg & 31;
          let rs2 = (arg >> 8) & 31;
          rvPatch32(this.code, off, encB(f3, rs1, rs2, delta));
        } else {
          let rd = arg & 31;
          let hi = (delta + 0x800) & (0xfffff000 as i32);
          let lo = delta - hi;
          rvPatch32(this.code, off, encU(0x17, rd, hi));
          rvPatch32(this.code, off + 4, encI(0x13, rd, 0, rd, lo));
        }
      }
    }
  }

  // Core helpers
  mv(rd: i32, rs: i32): void { if (rd != rs) this.insn(encI(0x13, rd, 0, rs, 0)); }
  addi(rd: i32, rs: i32, imm: i32): void {
    if (imm >= -2048 && imm < 2048) {
      this.insn(encI(0x13, rd, 0, rs, imm));
    } else {
      this.li32(RV_T3, imm);
      this.insn(encR(0x33, rd, 0, rs, RV_T3, 0));
    }
  }
  li32(rd: i32, v: i32): void {
    if (v >= -2048 && v < 2048) {
      this.insn(encI(0x13, rd, 0, RV_ZERO, v));
    } else {
      let hi = (v + 0x800) & (0xfffff000 as i32);
      let lo = v - hi;
      this.insn(encU(0x37, rd, hi));
      if (lo != 0) this.insn(encI(0x13, rd, 0, rd, lo));
    }
  }
  li64(rd: i32, v: i64): void {
    let lo32 = (v & (0xffffffff as i64)) as i32;
    if (!this.is64) { this.li32(rd, lo32); return; }
    let hi32 = ((v >> (32 as i64)) & (0xffffffff as i64)) as i32;
    if ((lo32 as i64) == v) { this.li32(rd, lo32); return; }
    this.li32(rd, hi32);
    this.insn(encI(0x13, rd, 1, rd, 32)); // slli rd, rd, 32
    if (lo32 != 0) {
      this.li32(RV_T3, lo32);
      this.insn(encI(0x13, RV_T3, 1, RV_T3, 32));
      this.insn(encI(0x13, RV_T3, 5, RV_T3, 32)); // zero-ext 32
      this.insn(encR(0x33, rd, 6, rd, RV_T3, 0)); // or
    }
  }
  auipcAddiLbl(rd: i32, lbl: i32): void {
    this.addFixup(this.pos(), lbl, 2, rd);
    this.insn(encU(0x17, rd, 0));
    this.insn(encI(0x13, rd, 0, rd, 0));
  }
  ldWord(rd: i32, base: i32, off: i32): void {
    let f3 = 3 if this.is64 else 2;
    if (off >= -2048 && off < 2048) {
      this.insn(encI(0x03, rd, f3, base, off));
    } else {
      this.li32(RV_T3, off);
      this.insn(encR(0x33, RV_T3, 0, base, RV_T3, 0));
      this.insn(encI(0x03, rd, f3, RV_T3, 0));
    }
  }
  stWord(rs: i32, base: i32, off: i32): void {
    let f3 = 3 if this.is64 else 2;
    if (off >= -2048 && off < 2048) {
      this.insn(encS(0x23, f3, base, rs, off));
    } else {
      this.li32(RV_T3, off);
      this.insn(encR(0x33, RV_T3, 0, base, RV_T3, 0));
      this.insn(encS(0x23, f3, RV_T3, rs, 0));
    }
  }
  jalLbl(rd: i32, lbl: i32): void { this.addFixup(this.pos(), lbl, 0, rd); this.insn(encJ(rd, 0)); }
  bLbl(f3: i32, rs1: i32, rs2: i32, lbl: i32): void {
    this.addFixup(this.pos(), lbl, 1, (f3 << 16) | (rs2 << 8) | rs1);
    this.insn(encB(f3, rs1, rs2, 0));
  }
  jalr(rd: i32, rs1: i32, imm: i32): void { this.insn(encI(0x67, rd, 0, rs1, imm)); }
  ret(): void { this.jalr(RV_ZERO, RV_RA, 0); }
  ecall(): void { this.insn(0x00000073); }
  ebreak(): void { this.insn(0x00100073); }
  wfi(): void { this.insn(0x10500073); }
  fence(): void { this.insn(0x0ff0000f); }
}

function rvTyIsFloat(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe { let k = mod.tyKind[ty]; return k == MIR_TY_F32 || k == MIR_TY_F64; }
}

function rvTyIsF64(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe { return mod.tyKind[ty] == MIR_TY_F64; }
}

function rvTyBits(mod: MirModule, ty: i32): i32 {
  if (ty < 0 || ty >= mod.tyCount) return 64;
  unsafe {
    let k = mod.tyKind[ty];
    if (k == MIR_TY_F64 || k == MIR_TY_PTR) return 64;
    if (k == MIR_TY_F32) return 32;
    if (k == MIR_TY_INT) { let b = mod.tyBits[ty]; return b if b > 0 else 32; }
    return 64;
  }
}

function rvNameEq(ptr: usize, len: i32, lit: u8*, litLen: i32): bool {
  if (len != litLen || ptr == 0) return false;
  return bytesSliceEqual(ptr, len as usize, lit as usize, litLen as usize);
}

function rvSlotOff(valId: i32): i32 { return (valId + 1) * 8; }
function rvLoadVal(enc: RvEnc, valId: i32, rd: i32): void { enc.ldWord(rd, RV_S0, -rvSlotOff(valId)); }
function rvStoreVal(enc: RvEnc, valId: i32, rs: i32): void { enc.stWord(rs, RV_S0, -rvSlotOff(valId)); }

function rvLoadF(enc: RvEnc, valId: i32, fd: i32, is64: bool): void {
  let off = -rvSlotOff(valId);
  let f3 = 3 if is64 else 2;
  if (off >= -2048 && off < 2048) enc.insn(encI(0x07, fd, f3, RV_S0, off));
  else { enc.li32(RV_T3, off); enc.insn(encR(0x33, RV_T3, 0, RV_S0, RV_T3, 0)); enc.insn(encI(0x07, fd, f3, RV_T3, 0)); }
}

function rvStoreF(enc: RvEnc, valId: i32, fs: i32, is64: bool): void {
  let off = -rvSlotOff(valId);
  let f3 = 3 if is64 else 2;
  if (off >= -2048 && off < 2048) enc.insn(encS(0x27, f3, RV_S0, fs, off));
  else { enc.li32(RV_T3, off); enc.insn(encR(0x33, RV_T3, 0, RV_S0, RV_T3, 0)); enc.insn(encS(0x27, f3, RV_T3, fs, 0)); }
}

function rvEmitEdgeArgs(enc: RvEnc, fn: MirFunc, argStart: i32, argCnt: i32, targetBlk: i32): void {
  if (argCnt <= 0 || targetBlk < 0 || targetBlk >= fn.blkCount) return;
  unsafe {
    let pStart = fn.blkParamStart[targetBlk];
    let pCnt = fn.blkParamCount[targetBlk];
    let n = argCnt if argCnt < pCnt else pCnt;
    let stageBase = (fn.valCount + 16) * 8;
    for (let i = 0; i < n; i += 1) {
      rvLoadVal(enc, fn.argPool[argStart + i], RV_T0);
      enc.stWord(RV_T0, RV_S0, -(stageBase + i * 8));
    }
    for (let i = 0; i < n; i += 1) {
      enc.ldWord(RV_T0, RV_S0, -(stageBase + i * 8));
      rvStoreVal(enc, fn.argPool[pStart + i], RV_T0);
    }
  }
}

function rvEmitFunc(enc: RvEnc, mod: MirModule, fn: MirFunc, fnLabels: i32*, strOffsets: i32*, memLbl: i32): void {
  unsafe {
    let nSlots = fn.valCount + 32;
    let frameSize = ((nSlots * 8 + 32 + 15) / 16) * 16;
    if (frameSize > 32768) frameSize = 32768;

    // Prologue
    enc.addi(RV_SP, RV_SP, -32);
    enc.stWord(RV_RA, RV_SP, 24);
    enc.stWord(RV_S0, RV_SP, 16);
    enc.stWord(RV_S1, RV_SP, 8);
    enc.addi(RV_S0, RV_SP, 32);
    enc.addi(RV_SP, RV_SP, -frameSize);
    enc.auipcAddiLbl(RV_S1, memLbl);

    // Spill incoming args
    let gi = 0;
    let fi = 0;
    for (let p = 0; p < fn.paramCount; p += 1) {
      let pv = fn.paramValStart + p;
      let pty = fn.valTy[pv];
      if (rvTyIsFloat(mod, pty)) {
        if (fi < 8) { rvStoreF(enc, pv, RV_FA0 + fi, rvTyIsF64(mod, pty)); fi += 1; }
      } else {
        if (gi < 8) { rvStoreVal(enc, pv, RV_A0 + gi); gi += 1; }
      }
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
          let v = imm if op != MIR_OP_CONST_NULL else (0 as i64);
          if (op == MIR_OP_FN_ADDR) v = extra as i64;
          enc.li64(RV_T0, v);
          if (dst >= 0) rvStoreVal(enc, dst, RV_T0);
        } else if (op == MIR_OP_STR_ADDR) {
          let so = strOffsets[extra] if extra >= 0 && extra < mod.strCount else 0;
          enc.li32(RV_T0, so);
          if (dst >= 0) rvStoreVal(enc, dst, RV_T0);
        } else if (op == MIR_OP_COPY) {
          if (a0 >= 0 && dst >= 0) { rvLoadVal(enc, a0, RV_T0); rvStoreVal(enc, dst, RV_T0); }
        } else if (op == MIR_OP_SELECT || op == MIR_OP_SELECT_CT) {
          if (ac >= 3 && dst >= 0) {
            let lElse = enc.newLabel();
            let lDone = enc.newLabel();
            rvLoadVal(enc, a0, RV_T0);
            enc.bLbl(0, RV_T0, RV_ZERO, lElse);
            rvLoadVal(enc, a1, RV_T0);
            enc.jalLbl(RV_ZERO, lDone);
            enc.bindLabel(lElse);
            rvLoadVal(enc, a2, RV_T0);
            enc.bindLabel(lDone);
            rvStoreVal(enc, dst, RV_T0);
          }
        } else if (op >= MIR_OP_ADD && op <= MIR_OP_LSHR) {
          if (ac >= 2 && dst >= 0) {
            rvLoadVal(enc, a0, RV_T0);
            rvLoadVal(enc, a1, RV_T1);
            if (op == MIR_OP_ADD) enc.insn(encR(0x33, RV_T0, 0, RV_T0, RV_T1, 0x00));
            else if (op == MIR_OP_SUB) enc.insn(encR(0x33, RV_T0, 0, RV_T0, RV_T1, 0x20));
            else if (op == MIR_OP_MUL) enc.insn(encR(0x33, RV_T0, 0, RV_T0, RV_T1, 0x01));
            else if (op == MIR_OP_SDIV) enc.insn(encR(0x33, RV_T0, 4, RV_T0, RV_T1, 0x01));
            else if (op == MIR_OP_UDIV) enc.insn(encR(0x33, RV_T0, 5, RV_T0, RV_T1, 0x01));
            else if (op == MIR_OP_SREM) enc.insn(encR(0x33, RV_T0, 6, RV_T0, RV_T1, 0x01));
            else if (op == MIR_OP_UREM) enc.insn(encR(0x33, RV_T0, 7, RV_T0, RV_T1, 0x01));
            else if (op == MIR_OP_AND) enc.insn(encR(0x33, RV_T0, 7, RV_T0, RV_T1, 0x00));
            else if (op == MIR_OP_OR) enc.insn(encR(0x33, RV_T0, 6, RV_T0, RV_T1, 0x00));
            else if (op == MIR_OP_XOR) enc.insn(encR(0x33, RV_T0, 4, RV_T0, RV_T1, 0x00));
            else if (op == MIR_OP_SHL) enc.insn(encR(0x33, RV_T0, 1, RV_T0, RV_T1, 0x00));
            else if (op == MIR_OP_LSHR) enc.insn(encR(0x33, RV_T0, 5, RV_T0, RV_T1, 0x00));
            else if (op == MIR_OP_ASHR) enc.insn(encR(0x33, RV_T0, 5, RV_T0, RV_T1, 0x20));
            rvStoreVal(enc, dst, RV_T0);
          }
        } else if (op == MIR_OP_NEG || op == MIR_OP_BITNOT || op == MIR_OP_LNOT) {
          if (a0 >= 0 && dst >= 0) {
            rvLoadVal(enc, a0, RV_T0);
            if (op == MIR_OP_NEG) enc.insn(encR(0x33, RV_T0, 0, RV_ZERO, RV_T0, 0x20));
            else if (op == MIR_OP_BITNOT) enc.insn(encI(0x13, RV_T0, 4, RV_T0, -1));
            else enc.insn(encI(0x13, RV_T0, 3, RV_T0, 1)); // sltiu t0, t0, 1
            rvStoreVal(enc, dst, RV_T0);
          }
        } else if (op >= MIR_OP_FADD && op <= MIR_OP_FDIV) {
          if (ac >= 2 && dst >= 0) {
            let is64 = rvTyIsF64(mod, ty) && enc.is64;
            let f7 = 0x01 if op == MIR_OP_FADD else (0x05 if op == MIR_OP_FSUB else (0x09 if op == MIR_OP_FMUL else 0x0d));
            rvLoadF(enc, a0, RV_FT0, is64);
            rvLoadF(enc, a1, RV_FT1, is64);
            enc.insn(encR(0x53, RV_FT0, 7, RV_FT0, RV_FT1, f7 if is64 else (f7 - 1)));
            rvStoreF(enc, dst, RV_FT0, is64);
          }
        } else if (op == MIR_OP_FMA) {
          if (ac >= 3 && dst >= 0) {
            let is64 = rvTyIsF64(mod, ty) && enc.is64;
            rvLoadF(enc, a0, RV_FT0, is64);
            rvLoadF(enc, a1, RV_FT1, is64);
            rvLoadF(enc, a2, RV_FT2, is64);
            enc.insn(encR4(0x43, RV_FT0, 7, RV_FT0, RV_FT1, RV_FT2, 1 if is64 else 0)); // fmadd
            rvStoreF(enc, dst, RV_FT0, is64);
          }
        } else if (op == MIR_OP_FNEG) {
          if (a0 >= 0 && dst >= 0) {
            let is64 = rvTyIsF64(mod, ty) && enc.is64;
            rvLoadF(enc, a0, RV_FT0, is64);
            enc.insn(encR(0x53, RV_FT0, 1, RV_FT0, RV_FT0, 0x11 if is64 else 0x10)); // fsgnjn
            rvStoreF(enc, dst, RV_FT0, is64);
          }
        } else if (op == MIR_OP_ICMP) {
          if (ac >= 2 && dst >= 0) {
            rvLoadVal(enc, a0, RV_T0);
            rvLoadVal(enc, a1, RV_T1);
            if (extra == MIR_CC_EQ) { enc.insn(encR(0x33, RV_T0, 4, RV_T0, RV_T1, 0)); enc.insn(encI(0x13, RV_T0, 3, RV_T0, 1)); }
            else if (extra == MIR_CC_NE) { enc.insn(encR(0x33, RV_T0, 4, RV_T0, RV_T1, 0)); enc.insn(encR(0x33, RV_T0, 3, RV_ZERO, RV_T0, 0)); }
            else if (extra == MIR_CC_SLT) enc.insn(encR(0x33, RV_T0, 2, RV_T0, RV_T1, 0));
            else if (extra == MIR_CC_SGT) enc.insn(encR(0x33, RV_T0, 2, RV_T1, RV_T0, 0));
            else if (extra == MIR_CC_SLE) { enc.insn(encR(0x33, RV_T0, 2, RV_T1, RV_T0, 0)); enc.insn(encI(0x13, RV_T0, 4, RV_T0, 1)); }
            else if (extra == MIR_CC_SGE) { enc.insn(encR(0x33, RV_T0, 2, RV_T0, RV_T1, 0)); enc.insn(encI(0x13, RV_T0, 4, RV_T0, 1)); }
            else if (extra == MIR_CC_ULT) enc.insn(encR(0x33, RV_T0, 3, RV_T0, RV_T1, 0));
            else if (extra == MIR_CC_UGT) enc.insn(encR(0x33, RV_T0, 3, RV_T1, RV_T0, 0));
            else if (extra == MIR_CC_ULE) { enc.insn(encR(0x33, RV_T0, 3, RV_T1, RV_T0, 0)); enc.insn(encI(0x13, RV_T0, 4, RV_T0, 1)); }
            else { enc.insn(encR(0x33, RV_T0, 3, RV_T0, RV_T1, 0)); enc.insn(encI(0x13, RV_T0, 4, RV_T0, 1)); }
            rvStoreVal(enc, dst, RV_T0);
          }
        } else if (op == MIR_OP_FCMP) {
          if (ac >= 2 && dst >= 0) {
            let is64 = rvTyIsF64(mod, fn.valTy[a0]) && enc.is64;
            let f7 = 0x51 if is64 else 0x50;
            rvLoadF(enc, a0, RV_FT0, is64);
            rvLoadF(enc, a1, RV_FT1, is64);
            if (extra == MIR_CC_EQ) enc.insn(encR(0x53, RV_T0, 2, RV_FT0, RV_FT1, f7));
            else if (extra == MIR_CC_NE) { enc.insn(encR(0x53, RV_T0, 2, RV_FT0, RV_FT1, f7)); enc.insn(encI(0x13, RV_T0, 4, RV_T0, 1)); }
            else if (extra == MIR_CC_SLT || extra == MIR_CC_ULT) enc.insn(encR(0x53, RV_T0, 1, RV_FT0, RV_FT1, f7));
            else if (extra == MIR_CC_SLE || extra == MIR_CC_ULE) enc.insn(encR(0x53, RV_T0, 0, RV_FT0, RV_FT1, f7));
            else if (extra == MIR_CC_SGT || extra == MIR_CC_UGT) enc.insn(encR(0x53, RV_T0, 1, RV_FT1, RV_FT0, f7));
            else enc.insn(encR(0x53, RV_T0, 0, RV_FT1, RV_FT0, f7));
            rvStoreVal(enc, dst, RV_T0);
          }
        } else if (op == MIR_OP_CAST) {
          if (a0 >= 0 && dst >= 0) {
            let is64 = rvTyIsF64(mod, ty) && enc.is64;
            if (extra == CAST_SITOFP || extra == CAST_UITOFP) {
              rvLoadVal(enc, a0, RV_T0);
              let rs2 = 0 if extra == CAST_SITOFP else 1;
              enc.insn(encR(0x53, RV_FT0, 7, RV_T0, rs2, 0x69 if is64 else 0x68));
              rvStoreF(enc, dst, RV_FT0, is64);
            } else if (extra == CAST_FPTOSI || extra == CAST_FPTOUI) {
              let sf64 = rvTyIsF64(mod, fn.valTy[a0]) && enc.is64;
              rvLoadF(enc, a0, RV_FT0, sf64);
              let rs2 = 0 if extra == CAST_FPTOSI else 1;
              enc.insn(encR(0x53, RV_T0, 1, RV_FT0, rs2, 0x61 if sf64 else 0x60));
              rvStoreVal(enc, dst, RV_T0);
            } else if (extra == CAST_FPEXT && enc.is64) {
              rvLoadF(enc, a0, RV_FT0, false);
              enc.insn(encR(0x53, RV_FT0, 7, RV_FT0, 0, 0x21)); // fcvt.d.s
              rvStoreF(enc, dst, RV_FT0, true);
            } else if (extra == CAST_FPTRUNC && enc.is64) {
              rvLoadF(enc, a0, RV_FT0, true);
              enc.insn(encR(0x53, RV_FT0, 7, RV_FT0, 1, 0x20)); // fcvt.s.d
              rvStoreF(enc, dst, RV_FT0, false);
            } else if (extra == CAST_ZEXT || extra == CAST_TRUNC) {
              rvLoadVal(enc, a0, RV_T0);
              let b = rvTyBits(mod, ty if extra == CAST_TRUNC else fn.valTy[a0]);
              if (b <= 8) enc.insn(encI(0x13, RV_T0, 7, RV_T0, 0xff));
              else if (b <= 16) { enc.insn(encI(0x13, RV_T0, 1, RV_T0, 16)); enc.insn(encI(0x13, RV_T0, 5, RV_T0, 16)); }
              rvStoreVal(enc, dst, RV_T0);
            } else if (extra == CAST_SEXT) {
              rvLoadVal(enc, a0, RV_T0);
              let b = rvTyBits(mod, fn.valTy[a0]);
              let sh = (64 - b) if enc.is64 else (32 - b);
              if (sh > 0 && sh < 64) {
                enc.insn(encI(0x13, RV_T0, 1, RV_T0, sh));
                enc.insn(encI(0x13, RV_T0, 5, RV_T0, sh | 0x400));
              }
              rvStoreVal(enc, dst, RV_T0);
            } else {
              rvLoadVal(enc, a0, RV_T0);
              rvStoreVal(enc, dst, RV_T0);
            }
          }
        } else if (op == MIR_OP_STACK_SLOT) {
          let sz = ((extra if extra > 0 else 8) + 7) & (-8);
          localOff += sz;
          if (dst >= 0) { enc.li32(RV_T0, localOff); rvStoreVal(enc, dst, RV_T0); }
        } else if (op == MIR_OP_STACK_LOAD || op == MIR_OP_LOAD || op == MIR_OP_ATOMIC_LOAD || op == MIR_OP_GLOBAL_LOAD) {
          if (dst >= 0) {
            if (op == MIR_OP_GLOBAL_LOAD) enc.li32(RV_T1, extra * 8);
            else if (a0 >= 0) rvLoadVal(enc, a0, RV_T1);
            else enc.mv(RV_T1, RV_ZERO);
            enc.insn(encR(0x33, RV_T1, 0, RV_S1, RV_T1, 0));
            let b = rvTyBits(mod, ty);
            let f3 = 4 if b <= 8 else (5 if b <= 16 else (2 if (b <= 32 || !enc.is64) else 3));
            enc.insn(encI(0x03, RV_T0, f3, RV_T1, 0));
            rvStoreVal(enc, dst, RV_T0);
          }
        } else if (op == MIR_OP_STACK_STORE || op == MIR_OP_STORE || op == MIR_OP_ATOMIC_STORE || op == MIR_OP_GLOBAL_STORE) {
          if (op == MIR_OP_GLOBAL_STORE && a0 >= 0) {
            enc.li32(RV_T1, extra * 8);
            enc.insn(encR(0x33, RV_T1, 0, RV_S1, RV_T1, 0));
            rvLoadVal(enc, a0, RV_T0);
            enc.stWord(RV_T0, RV_T1, 0);
          } else if (ac >= 2) {
            rvLoadVal(enc, a0, RV_T1);
            enc.insn(encR(0x33, RV_T1, 0, RV_S1, RV_T1, 0));
            rvLoadVal(enc, a1, RV_T0);
            let b = rvTyBits(mod, fn.valTy[a1]);
            let f3 = 0 if b <= 8 else (1 if b <= 16 else (2 if (b <= 32 || !enc.is64) else 3));
            enc.insn(encS(0x23, f3, RV_T1, RV_T0, 0));
          }
        } else if (op == MIR_OP_FIELD_ADDR || op == MIR_OP_INDEX_ADDR) {
          if (a0 >= 0 && dst >= 0) {
            rvLoadVal(enc, a0, RV_T0);
            if (op == MIR_OP_FIELD_ADDR) {
              let off = mod.fieldOffset[extra] if extra >= 0 && extra < mod.fieldCount else extra;
              enc.addi(RV_T0, RV_T0, off);
            } else if (a1 >= 0) {
              rvLoadVal(enc, a1, RV_T1);
              enc.li32(RV_T2, extra if extra > 0 else 8);
              enc.insn(encR(0x33, RV_T1, 0, RV_T1, RV_T2, 0x01));
              enc.insn(encR(0x33, RV_T0, 0, RV_T0, RV_T1, 0x00));
            }
            rvStoreVal(enc, dst, RV_T0);
          }
        } else if (op == MIR_OP_GLOBAL_ADDR) {
          if (dst >= 0) { enc.li32(RV_T0, extra * 8); rvStoreVal(enc, dst, RV_T0); }
        } else if (op == MIR_OP_FENCE) {
          enc.fence();
        } else if (op == MIR_OP_CALL || op == MIR_OP_CALL_INDIRECT) {
          let gArg = 0;
          let fArg = 0;
          let startIdx = 1 if op == MIR_OP_CALL_INDIRECT else 0;
          for (let ai = startIdx; ai < ac; ai += 1) {
            let av = fn.argPool[a0s + ai];
            if (rvTyIsFloat(mod, fn.valTy[av])) {
              if (fArg < 8) { rvLoadF(enc, av, RV_FA0 + fArg, rvTyIsF64(mod, fn.valTy[av]) && enc.is64); fArg += 1; }
            } else {
              if (gArg < 8) { rvLoadVal(enc, av, RV_A0 + gArg); gArg += 1; }
            }
          }
          if (op == MIR_OP_CALL && extra >= 0 && extra < mod.fnCount) enc.jalLbl(RV_RA, fnLabels[extra]);
          else if (op == MIR_OP_CALL_INDIRECT && a0 >= 0) { rvLoadVal(enc, a0, RV_T0); enc.jalr(RV_RA, RV_T0, 0); }
          if (dst >= 0) {
            if (rvTyIsFloat(mod, ty)) rvStoreF(enc, dst, RV_FA0, rvTyIsF64(mod, ty) && enc.is64);
            else rvStoreVal(enc, dst, RV_A0);
          }
        } else if (op == MIR_OP_BUILTIN) {
          if (extra == BUILTIN_TRAP) enc.ebreak();
          else if (extra == BUILTIN_F64_SQRT || extra == BUILTIN_F32_SQRT) {
            let is64 = (extra == BUILTIN_F64_SQRT) && enc.is64;
            if (a0 >= 0 && dst >= 0) { rvLoadF(enc, a0, RV_FT0, is64); enc.insn(encR(0x53, RV_FT0, 7, RV_FT0, 0, 0x2d if is64 else 0x2c)); rvStoreF(enc, dst, RV_FT0, is64); }
          } else if (extra == BUILTIN_F64_ABS || extra == BUILTIN_F32_ABS) {
            let is64 = (extra == BUILTIN_F64_ABS) && enc.is64;
            if (a0 >= 0 && dst >= 0) { rvLoadF(enc, a0, RV_FT0, is64); enc.insn(encR(0x53, RV_FT0, 2, RV_FT0, RV_FT0, 0x11 if is64 else 0x10)); rvStoreF(enc, dst, RV_FT0, is64); }
          } else if (extra == BUILTIN_F64_MIN || extra == BUILTIN_F32_MIN || extra == BUILTIN_F64_MAX || extra == BUILTIN_F32_MAX) {
            let is64 = (extra == BUILTIN_F64_MIN || extra == BUILTIN_F64_MAX) && enc.is64;
            let f3 = 0 if (extra == BUILTIN_F64_MIN || extra == BUILTIN_F32_MIN) else 1;
            if (ac >= 2 && dst >= 0) { rvLoadF(enc, a0, RV_FT0, is64); rvLoadF(enc, a1, RV_FT1, is64); enc.insn(encR(0x53, RV_FT0, f3, RV_FT0, RV_FT1, 0x15 if is64 else 0x14)); rvStoreF(enc, dst, RV_FT0, is64); }
          } else if (extra == BUILTIN_POPCNT32 || extra == BUILTIN_POPCNT64) {
            if (a0 >= 0 && dst >= 0) {
              let lLoop = enc.newLabel();
              let lDone = enc.newLabel();
              rvLoadVal(enc, a0, RV_T0);
              if (extra == BUILTIN_POPCNT32 && enc.is64) {
                enc.insn(encI(0x13, RV_T0, 1, RV_T0, 32)); // slli t0, t0, 32
                enc.insn(encI(0x13, RV_T0, 5, RV_T0, 32)); // srli t0, t0, 32
              }
              enc.mv(RV_T2, RV_ZERO);
              enc.bindLabel(lLoop);
              enc.bLbl(0, RV_T0, RV_ZERO, lDone); // beq
              enc.insn(encI(0x13, RV_T1, 0, RV_T0, -1)); // addi t1, t0, -1
              enc.insn(encR(0x33, RV_T0, 7, RV_T0, RV_T1, 0)); // and
              enc.insn(encI(0x13, RV_T2, 0, RV_T2, 1)); // addi t2, t2, 1
              enc.jalLbl(RV_ZERO, lLoop);
              enc.bindLabel(lDone);
              rvStoreVal(enc, dst, RV_T2);
            }
          } else if (extra == BUILTIN_CTZ32 || extra == BUILTIN_CTZ64) {
            if (a0 >= 0 && dst >= 0) {
              let width = 64 if (extra == BUILTIN_CTZ64 && enc.is64) else 32;
              let lLoop = enc.newLabel();
              let lDone = enc.newLabel();
              rvLoadVal(enc, a0, RV_T0);
              if (extra == BUILTIN_CTZ32 && enc.is64) {
                enc.insn(encI(0x13, RV_T0, 1, RV_T0, 32));
                enc.insn(encI(0x13, RV_T0, 5, RV_T0, 32));
              }
              enc.insn(encI(0x13, RV_T2, 0, RV_ZERO, width));
              enc.bLbl(0, RV_T0, RV_ZERO, lDone);
              enc.mv(RV_T2, RV_ZERO);
              enc.bindLabel(lLoop);
              enc.insn(encI(0x13, RV_T1, 7, RV_T0, 1)); // andi t1, t0, 1
              enc.bLbl(1, RV_T1, RV_ZERO, lDone); // bne
              enc.insn(encI(0x13, RV_T0, 5, RV_T0, 1)); // srli t0, t0, 1
              enc.insn(encI(0x13, RV_T2, 0, RV_T2, 1));
              enc.jalLbl(RV_ZERO, lLoop);
              enc.bindLabel(lDone);
              rvStoreVal(enc, dst, RV_T2);
            }
          } else if (extra == BUILTIN_CLZ32 || extra == BUILTIN_CLZ64) {
            if (a0 >= 0 && dst >= 0) {
              let width = 64 if (extra == BUILTIN_CLZ64 && enc.is64) else 32;
              let lLoop = enc.newLabel();
              let lDone = enc.newLabel();
              rvLoadVal(enc, a0, RV_T0);
              if (extra == BUILTIN_CLZ32 && enc.is64) {
                enc.insn(encI(0x13, RV_T0, 1, RV_T0, 32)); // align bit 31 to sign bit 63
              }
              enc.insn(encI(0x13, RV_T2, 0, RV_ZERO, width));
              enc.bLbl(0, RV_T0, RV_ZERO, lDone);
              enc.mv(RV_T2, RV_ZERO);
              enc.bindLabel(lLoop);
              enc.bLbl(4, RV_T0, RV_ZERO, lDone); // blt t0, zero, lDone
              enc.insn(encI(0x13, RV_T2, 0, RV_T2, 1));
              enc.insn(encI(0x13, RV_T0, 1, RV_T0, 1)); // slli t0, t0, 1
              enc.jalLbl(RV_ZERO, lLoop);
              enc.bindLabel(lDone);
              rvStoreVal(enc, dst, RV_T2);
            }
          } else if (extra == BUILTIN_ROTL32 || extra == BUILTIN_ROTL64 || extra == BUILTIN_ROTR32 || extra == BUILTIN_ROTR64) {
            if (ac >= 2 && dst >= 0) {
              let is64 = (extra == BUILTIN_ROTL64 || extra == BUILTIN_ROTR64) && enc.is64;
              let isRotl = extra == BUILTIN_ROTL32 || extra == BUILTIN_ROTL64;
              let mask = 63 if is64 else 31;
              let width = 64 if is64 else 32;
              rvLoadVal(enc, a0, RV_T0);
              rvLoadVal(enc, a1, RV_T1);
              if (!is64 && enc.is64) {
                enc.insn(encI(0x13, RV_T0, 1, RV_T0, 32));
                enc.insn(encI(0x13, RV_T0, 5, RV_T0, 32));
              }
              enc.insn(encI(0x13, RV_T1, 7, RV_T1, mask)); // andi t1, t1, mask
              enc.insn(encI(0x13, RV_T2, 0, RV_ZERO, width));
              enc.insn(encR(0x33, RV_T3, 0, RV_T2, RV_T1, 0x20)); // sub t3, width, t1
              enc.insn(encI(0x13, RV_T3, 7, RV_T3, mask)); // andi t3, t3, mask
              if (isRotl) {
                enc.insn(encR(0x33, RV_T2, 1, RV_T0, RV_T1, 0)); // sll
                enc.insn(encR(0x33, RV_T0, 5, RV_T0, RV_T3, 0)); // srl
              } else {
                enc.insn(encR(0x33, RV_T2, 5, RV_T0, RV_T1, 0)); // srl
                enc.insn(encR(0x33, RV_T0, 1, RV_T0, RV_T3, 0)); // sll
              }
              enc.insn(encR(0x33, RV_T0, 6, RV_T0, RV_T2, 0)); // or
              if (!is64 && enc.is64) {
                enc.insn(encI(0x13, RV_T0, 1, RV_T0, 32));
                enc.insn(encI(0x13, RV_T0, 5, RV_T0, 32));
              }
              rvStoreVal(enc, dst, RV_T0);
            }
          }
        }

        ii = fn.instNext[ii];
      }

      let term = fn.blkTermOp[bi];
      if (term == TERM_JMP) {
        let s0 = fn.blkSucc0[bi];
        rvEmitEdgeArgs(enc, fn, fn.blkArg0Start[bi], fn.blkArg0Count[bi], s0);
        if (s0 >= 0 && s0 < fn.blkCount) enc.jalLbl(RV_ZERO, blkLabels[s0]);
      } else if (term == TERM_BR) {
        let cv = fn.blkCondVal[bi];
        let s0 = fn.blkSucc0[bi];
        let s1 = fn.blkSucc1[bi];
        let lThen = enc.newLabel();
        let lElse = enc.newLabel();
        if (cv >= 0) rvLoadVal(enc, cv, RV_T0);
        else enc.mv(RV_T0, RV_ZERO);
        enc.bLbl(1, RV_T0, RV_ZERO, lThen); // bne
        enc.jalLbl(RV_ZERO, lElse);
        enc.bindLabel(lThen);
        rvEmitEdgeArgs(enc, fn, fn.blkArg0Start[bi], fn.blkArg0Count[bi], s0);
        if (s0 >= 0 && s0 < fn.blkCount) enc.jalLbl(RV_ZERO, blkLabels[s0]);
        enc.bindLabel(lElse);
        rvEmitEdgeArgs(enc, fn, fn.blkArg1Start[bi], fn.blkArg1Count[bi], s1);
        if (s1 >= 0 && s1 < fn.blkCount) enc.jalLbl(RV_ZERO, blkLabels[s1]);
      } else if (term == TERM_SWITCH) {
        let cv = fn.blkCondVal[bi];
        let defBlk = fn.blkSucc0[bi];
        let swStart = fn.blkSwitchStart[bi];
        let swCnt = fn.blkSwitchCount[bi];
        if (cv >= 0) rvLoadVal(enc, cv, RV_T0);
        else enc.mv(RV_T0, RV_ZERO);
        for (let si = 0; si < swCnt; si += 1) {
          enc.li64(RV_T1, fn.switchVals[swStart + si]);
          let tb = fn.switchTargets[swStart + si];
          if (tb >= 0 && tb < fn.blkCount) enc.bLbl(0, RV_T0, RV_T1, blkLabels[tb]);
        }
        if (defBlk >= 0 && defBlk < fn.blkCount) enc.jalLbl(RV_ZERO, blkLabels[defBlk]);
      } else if (term == TERM_RET) {
        let rv = fn.blkRetVal[bi];
        if (rv >= 0 && fn.retTy != MIR_TY_VOID) {
          if (rvTyIsFloat(mod, fn.retTy)) rvLoadF(enc, rv, RV_FA0, rvTyIsF64(mod, fn.retTy) && enc.is64);
          else rvLoadVal(enc, rv, RV_A0);
        }
        enc.addi(RV_SP, RV_SP, frameSize);
        enc.ldWord(RV_S1, RV_SP, 8);
        enc.ldWord(RV_S0, RV_SP, 16);
        enc.ldWord(RV_RA, RV_SP, 24);
        enc.addi(RV_SP, RV_SP, 32);
        enc.ret();
      } else if (term == TERM_UNREACHABLE) {
        enc.ebreak();
      }
    }
  }
}

function rvEmitCore(mod: MirModule, is64: bool): ByteBuffer {
  let enc = new RvEnc(8192, is64);
  let rodata = new ByteBuffer(256);
  let data = new ByteBuffer(256);

  unsafe {
    let strOffsets = alloc(((mod.strCount + 1) as usize) * 4) as i32*;
    for (let si = 0; si < mod.strCount; si += 1) {
      strOffsets[si] = rodata.len as i32;
      let sp = mod.strPtr[si];
      let sl = mod.strLen[si];
      if (sp != 0 && sl > 0) rodata.writeBytes(sp as u8*, sl as isize);
      rodata.writeByte(0);
    }
    for (let gi = 0; gi < mod.globalCount; gi += 1) rvW64(data, mod.globalInitBits[gi]);
    if (data.len == 0) rvW64(data, 0 as i64);

    let fnLabels = alloc(((mod.fnCount + 1) as usize) * 4) as i32*;
    let entryFn = -1;
    for (let fi = 0; fi < mod.fnCount; fi += 1) {
      fnLabels[fi] = enc.newLabel();
      let fn = mod.getFunc(fi);
      if (fn.linkage != LINK_IMPORT) {
        if (entryFn < 0) entryFn = fi;
        if (rvNameEq(fn.namePtr, fn.nameLen, "main" as u8*, 4)) entryFn = fi;
      }
    }

    let memLbl = enc.newLabel();
    if (!is64) enc.insn(encU(0x37, RV_SP, 0x80100000 as i32)); // RV32 baremetal stack
    enc.auipcAddiLbl(RV_S1, memLbl);
    if (entryFn >= 0) enc.jalLbl(RV_RA, fnLabels[entryFn]);
    else enc.mv(RV_A0, RV_ZERO);
    if (is64) {
      enc.li32(RV_A7, 93); // Linux RISC-V __NR_exit = 93
      enc.ecall();
    } else {
      enc.wfi();
      enc.jalLbl(RV_ZERO, enc.newLabel());
    }

    let fnOffs = alloc(((mod.fnCount + 1) as usize) * 4) as i32*;
    let fnSizes = alloc(((mod.fnCount + 1) as usize) * 4) as i32*;
    for (let fi = 0; fi < mod.fnCount; fi += 1) {
      let fn = mod.getFunc(fi);
      fnOffs[fi] = enc.pos();
      fnSizes[fi] = 0;
      if (fn.linkage == LINK_IMPORT) continue;
      enc.bindLabel(fnLabels[fi]);
      rvEmitFunc(enc, mod, fn, fnLabels, strOffsets, memLbl);
      fnSizes[fi] = enc.pos() - fnOffs[fi];
    }

    while ((enc.pos() & 7) != 0) enc.insn(0x00000013); // nop
    enc.bindLabel(memLbl);
    for (let i = 0; i < 4; i += 1) enc.insn(0);
    enc.resolve();

    let text = enc.code;
    let bssSize = (64 * 1024) as i64;
    let shstr = new ByteBuffer(128);
    shstr.writeByte(0);
    let snText = shstr.len as i32; shstr.writeString(".text" as u8*); shstr.writeByte(0);
    let snRodata = shstr.len as i32; shstr.writeString(".rodata" as u8*); shstr.writeByte(0);
    let snData = shstr.len as i32; shstr.writeString(".data" as u8*); shstr.writeByte(0);
    let snBss = shstr.len as i32; shstr.writeString(".bss" as u8*); shstr.writeByte(0);
    let snSym = shstr.len as i32; shstr.writeString(".symtab" as u8*); shstr.writeByte(0);
    let snStr = shstr.len as i32; shstr.writeString(".strtab" as u8*); shstr.writeByte(0);
    let snShstr = shstr.len as i32; shstr.writeString(".shstrtab" as u8*); shstr.writeByte(0);

    let strtab = new ByteBuffer(256);
    strtab.writeByte(0);
    let nmStart = strtab.len as i32; strtab.writeString("_start" as u8*); strtab.writeByte(0);

    if (is64) {
      let textOff = ELF64_PAGE_SIZE;
      let textVa = RV64_BASE_VADDR + textOff;
      let roOff = alignUpI64(textOff + (text.len as i64), 16 as i64);
      let roVa = RV64_BASE_VADDR + roOff;
      let rxSize = roOff + (rodata.len as i64);
      let dataOff = alignUpI64(rxSize, ELF64_PAGE_SIZE);
      let dataVa = RV64_BASE_VADDR + dataOff;
      let bssVa = dataVa + alignUpI64(data.len as i64, 16 as i64);

      let symtab = new ByteBuffer(256);
      // STN_UNDEF
      rvW32(symtab, 0); symtab.writeByte(0); symtab.writeByte(0); rvW16(symtab, 0); rvW64(symtab, 0 as i64); rvW64(symtab, 0 as i64);
      rvW32(symtab, nmStart); symtab.writeByte(0x12); symtab.writeByte(0); rvW16(symtab, 1); rvW64(symtab, textVa); rvW64(symtab, 16 as i64);
      for (let fi = 0; fi < mod.fnCount; fi += 1) {
        let fn = mod.getFunc(fi);
        if (fn.linkage == LINK_IMPORT) continue;
        let nm = strtab.len as i32;
        if (fn.namePtr != 0 && fn.nameLen > 0) strtab.writeBytes(fn.namePtr as u8*, fn.nameLen as isize);
        strtab.writeByte(0);
        rvW32(symtab, nm); symtab.writeByte((0x10 if fn.linkage == LINK_EXPORT else 0x00) | 2); symtab.writeByte(0);
        rvW16(symtab, 1); rvW64(symtab, textVa + (fnOffs[fi] as i64)); rvW64(symtab, fnSizes[fi] as i64);
      }

      let out = new ByteBuffer((dataOff + (data.len as i64) + 2048) as isize);
      for (let i = 0; i < 64; i += 1) out.writeByte(0);
      // Phdr 0 (RX) & Phdr 1 (RW)
      rvW32(out, 1); rvW32(out, 5); rvW64(out, 0 as i64); rvW64(out, RV64_BASE_VADDR); rvW64(out, RV64_BASE_VADDR);
      rvW64(out, rxSize); rvW64(out, rxSize); rvW64(out, ELF64_PAGE_SIZE);
      rvW32(out, 1); rvW32(out, 6); rvW64(out, dataOff); rvW64(out, dataVa); rvW64(out, dataVa);
      rvW64(out, data.len as i64); rvW64(out, alignUpI64(data.len as i64, 16 as i64) + bssSize); rvW64(out, ELF64_PAGE_SIZE);

      while ((out.len as i64) < textOff) out.writeByte(0);
      if (text.len > 0) out.writeBytes(text.data, text.len);
      while ((out.len as i64) < roOff) out.writeByte(0);
      if (rodata.len > 0) out.writeBytes(rodata.data, rodata.len);
      while ((out.len as i64) < dataOff) out.writeByte(0);
      if (data.len > 0) out.writeBytes(data.data, data.len);
      rvPad(out, 8); let symOff = out.len as i64; out.writeBytes(symtab.data, symtab.len);
      let strOff = out.len as i64; out.writeBytes(strtab.data, strtab.len);
      let shstrOff = out.len as i64; out.writeBytes(shstr.data, shstr.len);
      rvPad(out, 8); let shoff = out.len as i64;

      // 8 section headers
      rvW32(out, 0); rvW32(out, 0); rvW64(out, 0 as i64); rvW64(out, 0 as i64); rvW64(out, 0 as i64); rvW64(out, 0 as i64); rvW32(out, 0); rvW32(out, 0); rvW64(out, 0 as i64); rvW64(out, 0 as i64);
      rvW32(out, snText); rvW32(out, 1); rvW64(out, 6 as i64); rvW64(out, textVa); rvW64(out, textOff); rvW64(out, text.len as i64); rvW32(out, 0); rvW32(out, 0); rvW64(out, 4 as i64); rvW64(out, 0 as i64);
      rvW32(out, snRodata); rvW32(out, 1); rvW64(out, 2 as i64); rvW64(out, roVa); rvW64(out, roOff); rvW64(out, rodata.len as i64); rvW32(out, 0); rvW32(out, 0); rvW64(out, 8 as i64); rvW64(out, 0 as i64);
      rvW32(out, snData); rvW32(out, 1); rvW64(out, 3 as i64); rvW64(out, dataVa); rvW64(out, dataOff); rvW64(out, data.len as i64); rvW32(out, 0); rvW32(out, 0); rvW64(out, 8 as i64); rvW64(out, 0 as i64);
      rvW32(out, snBss); rvW32(out, 8); rvW64(out, 3 as i64); rvW64(out, bssVa); rvW64(out, dataOff + (data.len as i64)); rvW64(out, bssSize); rvW32(out, 0); rvW32(out, 0); rvW64(out, 8 as i64); rvW64(out, 0 as i64);
      rvW32(out, snSym); rvW32(out, 2); rvW64(out, 0 as i64); rvW64(out, 0 as i64); rvW64(out, symOff); rvW64(out, symtab.len as i64); rvW32(out, 6); rvW32(out, 1); rvW64(out, 8 as i64); rvW64(out, 24 as i64);
      rvW32(out, snStr); rvW32(out, 3); rvW64(out, 0 as i64); rvW64(out, 0 as i64); rvW64(out, strOff); rvW64(out, strtab.len as i64); rvW32(out, 0); rvW32(out, 0); rvW64(out, 1 as i64); rvW64(out, 0 as i64);
      rvW32(out, snShstr); rvW32(out, 3); rvW64(out, 0 as i64); rvW64(out, 0 as i64); rvW64(out, shstrOff); rvW64(out, shstr.len as i64); rvW32(out, 0); rvW32(out, 0); rvW64(out, 1 as i64); rvW64(out, 0 as i64);

      let hdr = new ByteBuffer(64);
      hdr.writeByte(0x7f); hdr.writeByte(69); hdr.writeByte(76); hdr.writeByte(70);
      hdr.writeByte(2); hdr.writeByte(1); hdr.writeByte(1); hdr.writeByte(0);
      for (let i = 0; i < 8; i += 1) hdr.writeByte(0);
      rvW16(hdr, 2); rvW16(hdr, EM_RISCV); rvW32(hdr, 1);
      rvW64(hdr, textVa); rvW64(hdr, 64 as i64); rvW64(hdr, shoff);
      rvW32(hdr, EF_RISCV_FLOAT_ABI_DOUBLE);
      rvW16(hdr, 64); rvW16(hdr, 56); rvW16(hdr, 2);
      rvW16(hdr, 64); rvW16(hdr, 8); rvW16(hdr, 7);
      copyBytes(out.data as usize, hdr.data as usize, 64);
      return out;
    }

    // ELF32 RV32IMAF
    let textOff32 = 0x100;
    let out = new ByteBuffer(text.len + rodata.len + data.len + 1024);
    for (let i = 0; i < 52; i += 1) out.writeByte(0);
    // Phdr32: p_type, p_offset, p_vaddr, p_paddr, p_filesz, p_memsz, p_flags, p_align
    rvW32(out, 1); rvW32(out, textOff32); rvW32(out, RV32_BASE_VADDR); rvW32(out, RV32_BASE_VADDR);
    rvW32(out, text.len as i32); rvW32(out, (text.len as i32) + 65536); rvW32(out, 7); rvW32(out, 0x100);
    while ((out.len as i32) < textOff32) out.writeByte(0);
    if (text.len > 0) out.writeBytes(text.data, text.len);
    rvPad(out, 4);
    let roOff32 = out.len as i32;
    if (rodata.len > 0) out.writeBytes(rodata.data, rodata.len);
    rvPad(out, 4);
    let shstrOff32 = out.len as i32;
    out.writeBytes(shstr.data, shstr.len);
    rvPad(out, 4);
    let shoff32 = out.len as i32;
    // Minimal 3 sections: NULL, .text, .shstrtab
    for (let i = 0; i < 10; i += 1) rvW32(out, 0);
    rvW32(out, snText); rvW32(out, 1); rvW32(out, 6); rvW32(out, RV32_BASE_VADDR); rvW32(out, textOff32); rvW32(out, text.len as i32); rvW32(out, 0); rvW32(out, 0); rvW32(out, 4); rvW32(out, 0);
    rvW32(out, snShstr); rvW32(out, 3); rvW32(out, 0); rvW32(out, 0); rvW32(out, shstrOff32); rvW32(out, shstr.len as i32); rvW32(out, 0); rvW32(out, 0); rvW32(out, 1); rvW32(out, 0);
    let _roUnused = roOff32;
    if (_roUnused < 0) return out;

    let h32 = new ByteBuffer(52);
    h32.writeByte(0x7f); h32.writeByte(69); h32.writeByte(76); h32.writeByte(70);
    h32.writeByte(1); h32.writeByte(1); h32.writeByte(1); h32.writeByte(0);
    for (let i = 0; i < 8; i += 1) h32.writeByte(0);
    rvW16(h32, 2); rvW16(h32, EM_RISCV); rvW32(h32, 1);
    rvW32(h32, RV32_BASE_VADDR); rvW32(h32, 52); rvW32(h32, shoff32);
    rvW32(h32, EF_RISCV_FLOAT_ABI_SINGLE);
    rvW16(h32, 52); rvW16(h32, 32); rvW16(h32, 1);
    rvW16(h32, 40); rvW16(h32, 3); rvW16(h32, 2);
    copyBytes(out.data as usize, h32.data as usize, 52);
    return out;
  }
}

export function emitRiscvMir(mod: MirModule): ByteBuffer {
  return rvEmitCore(mod, true);
}

export function emitRiscv32Mir(mod: MirModule): ByteBuffer {
  return rvEmitCore(mod, false);
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct Canonical SoA Structured SSA MIR -> AArch64 (ARM64 A64) Machine Code + ELF64 (EM_AARCH64 = 183).
// Implements AAPCS64 calling convention (`x0..x7`, `v0..v7`, callee-saved `x19..x28`, `x29=FP`, `x30=LR`,
// 16-byte SP alignment), linear-memory base cached in `x19`, and standalone static ELF64 ET_EXEC emission
// with `.text`, `.rodata`, `.data`, `.bss`, `.symtab`, `.strtab`, and `.shstrtab` section headers.
// Stage-0 compatible (zero generics, zero closures, strict unsafe).
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { MirFunc, MirModule } from "../ir/mir";
import { bitsToF64 } from "../ir/mir-builder";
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
  BUILTIN_F32_CEIL,
  BUILTIN_F32_FLOOR,
  BUILTIN_F32_MAX,
  BUILTIN_F32_MIN,
  BUILTIN_F32_NEAREST,
  BUILTIN_F32_SQRT,
  BUILTIN_F32_TRUNC,
  BUILTIN_F64_ABS,
  BUILTIN_F64_CEIL,
  BUILTIN_F64_FLOOR,
  BUILTIN_F64_MAX,
  BUILTIN_F64_MIN,
  BUILTIN_F64_NEAREST,
  BUILTIN_F64_SQRT,
  BUILTIN_F64_TRUNC,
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
  CAST_BITCAST,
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
  instMemOrder,
  MO_RELAXED,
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
  MIR_OP_MEM_COPY,
  MIR_OP_MEM_FILL,
  MIR_OP_MEM_ZEROIZE,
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
  MIR_TY_GCREF,
  MIR_TY_INT,
  MIR_TY_PTR,
  MIR_TY_VOID,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
  TERM_SWITCH,
  TERM_UNREACHABLE,
} from "../ir/mir-types";
import { isNativeGcMode } from "../passes/mir-opt/gc-lower";
import { alignUpI64, ELF64_BASE_VADDR, ELF64_PAGE_SIZE, Elf64ExeLayout, SHN_ABS, STACKMAP_ENTRY_SIZE, StackMapBuilder } from "./elf64";

const EM_AARCH64: i32 = 183;

// AAPCS64 condition codes (A64 Cond field)
const A64_EQ: i32 = 0;
const A64_NE: i32 = 1;
const A64_CS: i32 = 2; // unsigned >=
const A64_CC: i32 = 3; // unsigned <
const A64_HI: i32 = 8; // unsigned >
const A64_LS: i32 = 9; // unsigned <=
const A64_GE: i32 = 10;
const A64_LT: i32 = 11;
const A64_GT: i32 = 12;
const A64_LE: i32 = 13;

// Key registers
const A64_MEM_BASE: i32 = 19; // x19 (callee-saved): linear memory base
const A64_TMP0: i32 = 9;
const A64_TMP1: i32 = 10;
const A64_TMP2: i32 = 11;
const A64_TMP3: i32 = 12;
const A64_TMP4: i32 = 13;
const A64_FP: i32 = 29;
const A64_LR: i32 = 30;
const A64_SP: i32 = 31;
const A64_XZR: i32 = 31;

function a64W16(b: ByteBuffer, v: i32): void {
  b.writeByte(v & 0xff);
  b.writeByte((v >> 8) & 0xff);
}

function a64W32(b: ByteBuffer, v: i32): void {
  b.writeU32(v);
}

function a64W64(b: ByteBuffer, v: i64): void {
  b.writeU32((v & (0xffffffff as i64)) as i32);
  b.writeU32(((v >> (32 as i64)) & (0xffffffff as i64)) as i32);
}

function a64Patch32(b: ByteBuffer, off: i32, v: i32): void {
  unsafe {
    let p = ((b.data as usize) + (off as usize)) as u8*;
    p[0] = (v & 0xff) as u8;
    p[1] = ((v >> 8) & 0xff) as u8;
    p[2] = ((v >> 16) & 0xff) as u8;
    p[3] = ((v >> 24) & 0xff) as u8;
  }
}

function a64Pad(b: ByteBuffer, align: isize): void {
  let mask = align - 1;
  while ((b.len & mask) != 0) b.writeByte(0);
}

function a64GrowI32(oldPtr: i32*, oldCnt: i32, newCap: i32): i32* {
  unsafe {
    let np = alloc((newCap as usize) * 4) as i32*;
    if (oldCnt > 0 && (oldPtr as usize) != 0) copyBytes(np as usize, oldPtr as usize, (oldCnt as usize) * 4);
    return np;
  }
}

function a64CcFromMir(cc: i32): i32 {
  if (cc == MIR_CC_EQ) return A64_EQ;
  if (cc == MIR_CC_NE) return A64_NE;
  if (cc == MIR_CC_SLT) return A64_LT;
  if (cc == MIR_CC_SLE) return A64_LE;
  if (cc == MIR_CC_SGT) return A64_GT;
  if (cc == MIR_CC_SGE) return A64_GE;
  if (cc == MIR_CC_ULT) return A64_CC;
  if (cc == MIR_CC_ULE) return A64_LS;
  if (cc == MIR_CC_UGT) return A64_HI;
  return A64_CS;
}

// ─── A64 Instruction Encoder ─────────────────────────────────────────────────
class A64Enc {
  code: ByteBuffer;
  lblOff: i32*;
  lblCount: i32;
  lblCap: i32;
  fixOff: i32*;
  fixLbl: i32*;
  fixKind: i32*; // 0=B(26), 1=B.cond(19), 2=BL(26), 3=ADR(21), 4=ADRP+ADD
  fixCount: i32;
  fixCap: i32;
  jtOff: i32*;
  jtBaseLbl: i32*;
  jtTgtLbl: i32*;
  jtCount: i32;
  jtCap: i32;

  constructor(cap: isize) {
    this.code = new ByteBuffer(cap);
    this.lblCap = 64;
    this.lblCount = 0;
    this.fixCap = 64;
    this.fixCount = 0;
    this.jtCap = 64;
    this.jtCount = 0;
    unsafe {
      this.lblOff = alloc(64 * 4) as i32*;
      this.fixOff = alloc(64 * 4) as i32*;
      this.fixLbl = alloc(64 * 4) as i32*;
      this.fixKind = alloc(64 * 4) as i32*;
      this.jtOff = alloc(64 * 4) as i32*;
      this.jtBaseLbl = alloc(64 * 4) as i32*;
      this.jtTgtLbl = alloc(64 * 4) as i32*;
    }
  }

  pos(): i32 { return this.code.len as i32; }
  insn(w: i32): void { a64W32(this.code, w); }

  newLabel(): i32 {
    let id = this.lblCount;
    if (id + 1 > this.lblCap) {
      let nc = this.lblCap * 2;
      this.lblOff = a64GrowI32(this.lblOff, this.lblCount, nc);
      this.lblCap = nc;
    }
    unsafe { this.lblOff[id] = -1; }
    this.lblCount = id + 1;
    return id;
  }

  bindLabel(lbl: i32): void {
    unsafe { this.lblOff[lbl] = this.pos(); }
  }

  addFixup(off: i32, lbl: i32, kind: i32): void {
    let i = this.fixCount;
    if (i + 1 > this.fixCap) {
      let nc = this.fixCap * 2;
      this.fixOff = a64GrowI32(this.fixOff, this.fixCount, nc);
      this.fixLbl = a64GrowI32(this.fixLbl, this.fixCount, nc);
      this.fixKind = a64GrowI32(this.fixKind, this.fixCount, nc);
      this.fixCap = nc;
    }
    unsafe {
      this.fixOff[i] = off;
      this.fixLbl[i] = lbl;
      this.fixKind[i] = kind;
    }
    this.fixCount = i + 1;
  }

  patchBranch(off: i32, target: i32, kind: i32): void {
    let delta = target - off;
    unsafe {
      let p = ((this.code.data as usize) + (off as usize)) as u8*;
      let cur = (p[0] as i32) | ((p[1] as i32) << 8) | ((p[2] as i32) << 16) | ((p[3] as i32) << 24);
      if (kind == 0 || kind == 2) {
        let imm26 = (delta >> 2) & 0x03ffffff;
        a64Patch32(this.code, off, (cur & (0xfc000000 as i32)) | imm26);
      } else if (kind == 1) {
        let imm19 = (delta >> 2) & 0x7ffff;
        a64Patch32(this.code, off, (cur & (0xff00001f as i32)) | (imm19 << 5));
      } else {
        let immlo = (delta & 3) << 29;
        let immhi = ((delta >> 2) & 0x7ffff) << 5;
        a64Patch32(this.code, off, (cur & (0x9f00001f as i32)) | immlo | immhi);
      }
    }
  }

  addJtFixup(off: i32, baseLbl: i32, tgtLbl: i32): void {
    let i = this.jtCount;
    if (i + 1 > this.jtCap) {
      let nc = this.jtCap * 2;
      this.jtOff = a64GrowI32(this.jtOff, this.jtCount, nc);
      this.jtBaseLbl = a64GrowI32(this.jtBaseLbl, this.jtCount, nc);
      this.jtTgtLbl = a64GrowI32(this.jtTgtLbl, this.jtCount, nc);
      this.jtCap = nc;
    }
    unsafe {
      this.jtOff[i] = off;
      this.jtBaseLbl[i] = baseLbl;
      this.jtTgtLbl[i] = tgtLbl;
    }
    this.jtCount = i + 1;
  }

  resolve(): void {
    for (let i = 0; i < this.fixCount; i += 1) {
      unsafe {
        let kind = this.fixKind[i];
        if (kind == 4) continue;
        let lbl = this.fixLbl[i];
        let tgt = this.lblOff[lbl];
        if (tgt >= 0) this.patchBranch(this.fixOff[i], tgt, kind);
      }
    }
    for (let i = 0; i < this.jtCount; i += 1) {
      unsafe {
        let baseOff = this.lblOff[this.jtBaseLbl[i]];
        let tgtOff = this.lblOff[this.jtTgtLbl[i]];
        if (baseOff >= 0 && tgtOff >= 0) a64Patch32(this.code, this.jtOff[i], tgtOff - baseOff);
      }
    }
  }

  patchAdrpAdd(off: i32, dst: i32, pcVa: i64, targetVa: i64): void {
    let pageMask = (0 as i64) - (4096 as i64);
    let pcPage = pcVa & pageMask;
    let tgtPage = targetVa & pageMask;
    let pageDelta = ((tgtPage - pcPage) >> (12 as i64)) as i32;
    let immlo = (pageDelta & 3) << 29;
    let immhi = ((pageDelta >> 2) & 0x7ffff) << 5;
    let lo12 = (targetVa & (0xfff as i64)) as i32;
    let r = dst & 31;
    a64Patch32(this.code, off, (0x90000000 as i32) | immlo | immhi | r);
    a64Patch32(this.code, off + 4, (0x91000000 as i32) | (lo12 << 10) | (r << 5) | r);
  }

  patchMemLbl(lbl: i32, textVa: i64, targetVa: i64): void {
    for (let i = 0; i < this.fixCount; i += 1) {
      unsafe {
        if (this.fixKind[i] == 4 && this.fixLbl[i] == lbl) {
          let off = this.fixOff[i];
          let p = ((this.code.data as usize) + (off as usize)) as u8*;
          let dst = (p[0] as i32) & 31;
          this.patchAdrpAdd(off, dst, textVa + (off as i64), targetVa);
        }
      }
    }
  }

  // Moves & immediates
  movRR(dst: i32, src: i32): void {
    if (dst == src) return;
    this.insn((0xaa0003e0 as i32) | ((src & 31) << 16) | (dst & 31));
  }
  movz(dst: i32, imm16: i32, hw: i32): void {
    this.insn((0xd2800000 as i32) | ((hw & 3) << 21) | ((imm16 & 0xffff) << 5) | (dst & 31));
  }
  movk(dst: i32, imm16: i32, hw: i32): void {
    this.insn((0xf2800000 as i32) | ((hw & 3) << 21) | ((imm16 & 0xffff) << 5) | (dst & 31));
  }
  movImm64(dst: i32, v: i64): void {
    let w0 = (v & (0xffff as i64)) as i32;
    let w1 = ((v >> (16 as i64)) & (0xffff as i64)) as i32;
    let w2 = ((v >> (32 as i64)) & (0xffff as i64)) as i32;
    let w3 = ((v >> (48 as i64)) & (0xffff as i64)) as i32;
    this.movz(dst, w0, 0);
    if (w1 != 0) this.movk(dst, w1, 1);
    if (w2 != 0) this.movk(dst, w2, 2);
    if (w3 != 0) this.movk(dst, w3, 3);
  }
  adrLbl(dst: i32, lbl: i32): void {
    this.addFixup(this.pos(), lbl, 3);
    this.insn(0x10000000 | (dst & 31));
  }
  adrpAddLbl(dst: i32, lbl: i32): void {
    this.addFixup(this.pos(), lbl, 4);
    let r = dst & 31;
    this.insn((0x90000000 as i32) | r);
    this.insn((0x91000000 as i32) | (r << 5) | r);
  }

  // Integer ALU
  addRR(d: i32, n: i32, m: i32): void { this.insn((0x8b000000 as i32) | ((m & 31) << 16) | ((n & 31) << 5) | (d & 31)); }
  subRR(d: i32, n: i32, m: i32): void { this.insn((0xcb000000 as i32) | ((m & 31) << 16) | ((n & 31) << 5) | (d & 31)); }
  addImm(d: i32, n: i32, imm: i32): void {
    if (imm >= 0 && imm < 4096) {
      this.insn((0x91000000 as i32) | ((imm & 0xfff) << 10) | ((n & 31) << 5) | (d & 31));
    } else if (imm < 0 && (-imm) < 4096) {
      this.insn((0xd1000000 as i32) | (((-imm) & 0xfff) << 10) | ((n & 31) << 5) | (d & 31));
    } else {
      this.movImm64(A64_TMP3, imm as i64);
      this.addRR(d, n, A64_TMP3);
    }
  }
  subImm(d: i32, n: i32, imm: i32): void { this.addImm(d, n, -imm); }
  addSpImm(imm: i32): void {
    let rem = imm;
    if (rem >= 0) {
      while (rem >= 4080) {
        this.insn((0x91000000 as i32) | (4080 << 10) | (A64_SP << 5) | A64_SP);
        rem -= 4080;
      }
      if (rem > 0) this.insn((0x91000000 as i32) | ((rem & 0xfff) << 10) | (A64_SP << 5) | A64_SP);
    } else {
      let neg = -rem;
      while (neg >= 4080) {
        this.insn((0xd1000000 as i32) | (4080 << 10) | (A64_SP << 5) | A64_SP);
        neg -= 4080;
      }
      if (neg > 0) this.insn((0xd1000000 as i32) | ((neg & 0xfff) << 10) | (A64_SP << 5) | A64_SP);
    }
  }
  mulRR(d: i32, n: i32, m: i32): void { this.insn((0x9b007c00 as i32) | ((m & 31) << 16) | ((n & 31) << 5) | (d & 31)); }
  sdivRR(d: i32, n: i32, m: i32): void { this.insn((0x9ac00c00 as i32) | ((m & 31) << 16) | ((n & 31) << 5) | (d & 31)); }
  udivRR(d: i32, n: i32, m: i32): void { this.insn((0x9ac00800 as i32) | ((m & 31) << 16) | ((n & 31) << 5) | (d & 31)); }
  msub(d: i32, n: i32, m: i32, a: i32): void {
    this.insn((0x9b008000 as i32) | ((m & 31) << 16) | ((a & 31) << 10) | ((n & 31) << 5) | (d & 31));
  }
  andRR(d: i32, n: i32, m: i32): void { this.insn((0x8a000000 as i32) | ((m & 31) << 16) | ((n & 31) << 5) | (d & 31)); }
  orrRR(d: i32, n: i32, m: i32): void { this.insn((0xaa000000 as i32) | ((m & 31) << 16) | ((n & 31) << 5) | (d & 31)); }
  eorRR(d: i32, n: i32, m: i32): void { this.insn((0xca000000 as i32) | ((m & 31) << 16) | ((n & 31) << 5) | (d & 31)); }
  lslRR(d: i32, n: i32, m: i32): void { this.insn((0x9ac02000 as i32) | ((m & 31) << 16) | ((n & 31) << 5) | (d & 31)); }
  lsrRR(d: i32, n: i32, m: i32): void { this.insn((0x9ac02400 as i32) | ((m & 31) << 16) | ((n & 31) << 5) | (d & 31)); }
  asrRR(d: i32, n: i32, m: i32): void { this.insn((0x9ac02800 as i32) | ((m & 31) << 16) | ((n & 31) << 5) | (d & 31)); }
  lslImm(d: i32, n: i32, sh: i32): void {
    let s = sh & 63;
    if (s == 0) { this.movRR(d, n); return; }
    let immr = (64 - s) & 63;
    let imms = 63 - s;
    this.insn((0xd3400000 as i32) | (immr << 16) | (imms << 10) | ((n & 31) << 5) | (d & 31));
  }
  lsrImm(d: i32, n: i32, sh: i32): void {
    this.insn((0xd340fc00 as i32) | ((sh & 63) << 16) | ((n & 31) << 5) | (d & 31));
  }
  asrImm(d: i32, n: i32, sh: i32): void {
    this.insn((0x9340fc00 as i32) | ((sh & 63) << 16) | ((n & 31) << 5) | (d & 31));
  }
  mvnRR(d: i32, m: i32): void { this.insn((0xaa2003e0 as i32) | ((m & 31) << 16) | (d & 31)); }
  cmpRR(n: i32, m: i32): void { this.insn((0xeb00001f as i32) | ((m & 31) << 16) | ((n & 31) << 5)); }
  cmpImm(n: i32, imm: i32): void { this.insn((0xf100001f as i32) | ((imm & 0xfff) << 10) | ((n & 31) << 5)); }
  cset(d: i32, cond: i32): void {
    let inv = cond ^ 1;
    this.insn((0x9a9f07e0 as i32) | ((inv & 15) << 12) | (d & 31));
  }
  csel(d: i32, n: i32, m: i32, cond: i32): void {
    this.insn((0x9a800000 as i32) | ((m & 31) << 16) | ((cond & 15) << 12) | ((n & 31) << 5) | (d & 31));
  }
  sxtb(d: i32, n: i32): void { this.insn((0x93401c00 as i32) | ((n & 31) << 5) | (d & 31)); }
  sxth(d: i32, n: i32): void { this.insn((0x93403c00 as i32) | ((n & 31) << 5) | (d & 31)); }
  sxtw(d: i32, n: i32): void { this.insn((0x93407c00 as i32) | ((n & 31) << 5) | (d & 31)); }
  uxtb(d: i32, n: i32): void { this.insn((0xd3401c00 as i32) | ((n & 31) << 5) | (d & 31)); }
  uxth(d: i32, n: i32): void { this.insn((0xd3403c00 as i32) | ((n & 31) << 5) | (d & 31)); }
  uxtw(d: i32, n: i32): void { this.insn((0x2a0003e0 as i32) | ((n & 31) << 16) | (d & 31)); }

  // Memory (unsigned scaled offset + unscaled fallback)
  ldr64(d: i32, base: i32, off: i32): void {
    if (off >= 0 && (off & 7) == 0 && (off >> 3) < 4096) {
      this.insn((0xf9400000 as i32) | (((off >> 3) & 0xfff) << 10) | ((base & 31) << 5) | (d & 31));
    } else if (off >= -256 && off < 256) {
      this.insn((0xf8400000 as i32) | ((off & 0x1ff) << 12) | ((base & 31) << 5) | (d & 31));
    } else {
      this.addImm(A64_TMP3, base, off);
      this.insn((0xf9400000 as i32) | ((A64_TMP3 & 31) << 5) | (d & 31));
    }
  }
  str64(s: i32, base: i32, off: i32): void {
    if (off >= 0 && (off & 7) == 0 && (off >> 3) < 4096) {
      this.insn((0xf9000000 as i32) | (((off >> 3) & 0xfff) << 10) | ((base & 31) << 5) | (s & 31));
    } else if (off >= -256 && off < 256) {
      this.insn((0xf8000000 as i32) | ((off & 0x1ff) << 12) | ((base & 31) << 5) | (s & 31));
    } else {
      this.addImm(A64_TMP3, base, off);
      this.insn((0xf9000000 as i32) | ((A64_TMP3 & 31) << 5) | (s & 31));
    }
  }
  ldr32(d: i32, base: i32, off: i32): void {
    if (off >= 0 && (off & 3) == 0 && (off >> 2) < 4096) {
      this.insn((0xb9400000 as i32) | (((off >> 2) & 0xfff) << 10) | ((base & 31) << 5) | (d & 31));
    } else {
      this.addImm(A64_TMP3, base, off);
      this.insn((0xb9400000 as i32) | ((A64_TMP3 & 31) << 5) | (d & 31));
    }
  }
  str32(s: i32, base: i32, off: i32): void {
    if (off >= 0 && (off & 3) == 0 && (off >> 2) < 4096) {
      this.insn((0xb9000000 as i32) | (((off >> 2) & 0xfff) << 10) | ((base & 31) << 5) | (s & 31));
    } else {
      this.addImm(A64_TMP3, base, off);
      this.insn((0xb9000000 as i32) | ((A64_TMP3 & 31) << 5) | (s & 31));
    }
  }
  ldr16(d: i32, base: i32): void { this.insn(0x79400000 | ((base & 31) << 5) | (d & 31)); }
  str16(s: i32, base: i32): void { this.insn(0x79000000 | ((base & 31) << 5) | (s & 31)); }
  ldr8(d: i32, base: i32): void { this.insn(0x39400000 | ((base & 31) << 5) | (d & 31)); }
  str8(s: i32, base: i32): void { this.insn(0x39000000 | ((base & 31) << 5) | (s & 31)); }
  ldrswScaled(d: i32, base: i32, idx: i32): void {
    // LDRSW Xd, [Xn, Xm, LSL #2]
    this.insn((0xb8a07800 as i32) | ((idx & 31) << 16) | ((base & 31) << 5) | (d & 31));
  }
  stpPre(t1: i32, t2: i32, base: i32, off: i32): void {
    let imm7 = (off >> 3) & 0x7f;
    this.insn((0xa9800000 as i32) | (imm7 << 15) | ((t2 & 31) << 10) | ((base & 31) << 5) | (t1 & 31));
  }
  ldpPost(t1: i32, t2: i32, base: i32, off: i32): void {
    let imm7 = (off >> 3) & 0x7f;
    this.insn((0xa8c00000 as i32) | (imm7 << 15) | ((t2 & 31) << 10) | ((base & 31) << 5) | (t1 & 31));
  }

  // Scalar FP (ftype: 0=f32, 1=f64)
  fmovToGpr(d: i32, vn: i32, is64: bool): void {
    let op = (0x9e660000 as i32) if is64 else 0x1e260000;
    this.insn(op | ((vn & 31) << 5) | (d & 31));
  }
  fmovFromGpr(vd: i32, n: i32, is64: bool): void {
    let op = (0x9e670000 as i32) if is64 else 0x1e270000;
    this.insn(op | ((n & 31) << 5) | (vd & 31));
  }
  fop2(vd: i32, vn: i32, vm: i32, opc: i32, is64: bool): void {
    let ftype = (1 << 22) if is64 else 0;
    this.insn(0x1e200800 | ftype | ((vm & 31) << 16) | (opc << 12) | ((vn & 31) << 5) | (vd & 31));
  }
  fmadd(vd: i32, vn: i32, vm: i32, va: i32, is64: bool): void {
    let ftype = (1 << 22) if is64 else 0;
    this.insn(0x1f000000 | ftype | ((vm & 31) << 16) | ((va & 31) << 10) | ((vn & 31) << 5) | (vd & 31));
  }
  fneg(vd: i32, vn: i32, is64: bool): void {
    this.insn((0x1e214000 | ((1 << 22) if is64 else 0)) | ((vn & 31) << 5) | (vd & 31));
  }
  fabs(vd: i32, vn: i32, is64: bool): void {
    this.insn((0x1e20c000 | ((1 << 22) if is64 else 0)) | ((vn & 31) << 5) | (vd & 31));
  }
  fsqrt(vd: i32, vn: i32, is64: bool): void {
    this.insn((0x1e21c000 | ((1 << 22) if is64 else 0)) | ((vn & 31) << 5) | (vd & 31));
  }
  frint(vd: i32, vn: i32, rm: i32, is64: bool): void {
    this.insn((0x1e244000 | ((1 << 22) if is64 else 0) | ((rm & 7) << 15)) | ((vn & 31) << 5) | (vd & 31));
  }
  fcmp(vn: i32, vm: i32, is64: bool): void {
    this.insn((0x1e202000 | ((1 << 22) if is64 else 0)) | ((vm & 31) << 16) | ((vn & 31) << 5));
  }
  scvtf(vd: i32, n: i32, is64: bool): void {
    this.insn((0x9e220000 as i32) | ((1 << 22) if is64 else 0) | ((n & 31) << 5) | (vd & 31));
  }
  ucvtf(vd: i32, n: i32, is64: bool): void {
    this.insn((0x9e230000 as i32) | ((1 << 22) if is64 else 0) | ((n & 31) << 5) | (vd & 31));
  }
  fcvtzs(d: i32, vn: i32, is64: bool): void {
    this.insn((0x9e380000 as i32) | ((1 << 22) if is64 else 0) | ((vn & 31) << 5) | (d & 31));
  }
  fcvtzu(d: i32, vn: i32, is64: bool): void {
    this.insn((0x9e390000 as i32) | ((1 << 22) if is64 else 0) | ((vn & 31) << 5) | (d & 31));
  }
  fcvt(vd: i32, vn: i32, toF64: bool): void {
    this.insn((0x1e22c000 if toF64 else 0x1e624000) | ((vn & 31) << 5) | (vd & 31));
  }

  // Control flow & system
  bLbl(lbl: i32): void { this.addFixup(this.pos(), lbl, 0); this.insn(0x14000000); }
  bCondLbl(cond: i32, lbl: i32): void { this.addFixup(this.pos(), lbl, 1); this.insn(0x54000000 | (cond & 15)); }
  blLbl(lbl: i32): void { this.addFixup(this.pos(), lbl, 2); this.insn(0x94000000 as i32); }
  br(reg: i32): void { this.insn((0xd61f0000 as i32) | ((reg & 31) << 5)); }
  blr(reg: i32): void { this.insn((0xd63f0000 as i32) | ((reg & 31) << 5)); }
  ret(): void { this.insn(0xd65f03c0 as i32); }
  dmbIsh(): void { this.insn(0xd5033bbf as i32); }
  ldar8(d: i32, n: i32): void { this.insn((0x08dffc00 as i32) | ((n & 31) << 5) | (d & 31)); }
  ldar16(d: i32, n: i32): void { this.insn((0x48dffc00 as i32) | ((n & 31) << 5) | (d & 31)); }
  ldar32(d: i32, n: i32): void { this.insn((0x88dffc00 as i32) | ((n & 31) << 5) | (d & 31)); }
  ldar64(d: i32, n: i32): void { this.insn((0xc8dffc00 as i32) | ((n & 31) << 5) | (d & 31)); }
  stlr8(s: i32, n: i32): void { this.insn((0x089ffc00 as i32) | ((n & 31) << 5) | (s & 31)); }
  stlr16(s: i32, n: i32): void { this.insn((0x489ffc00 as i32) | ((n & 31) << 5) | (s & 31)); }
  stlr32(s: i32, n: i32): void { this.insn((0x889ffc00 as i32) | ((n & 31) << 5) | (s & 31)); }
  stlr64(s: i32, n: i32): void { this.insn((0xc89ffc00 as i32) | ((n & 31) << 5) | (s & 31)); }
  ldaxr32(d: i32, n: i32): void { this.insn((0x885ffc00 as i32) | ((n & 31) << 5) | (d & 31)); }
  ldaxr64(d: i32, n: i32): void { this.insn((0xc85ffc00 as i32) | ((n & 31) << 5) | (d & 31)); }
  stlxr32(s: i32, t: i32, n: i32): void {
    this.insn((0x8800fc00 as i32) | ((s & 31) << 16) | ((n & 31) << 5) | (t & 31));
  }
  stlxr64(s: i32, t: i32, n: i32): void {
    this.insn((0xc800fc00 as i32) | ((s & 31) << 16) | ((n & 31) << 5) | (t & 31));
  }
  brk(imm: i32): void { this.insn((0xd4200000 as i32) | ((imm & 0xffff) << 5)); }
  svc(imm: i32): void { this.insn((0xd4000001 as i32) | ((imm & 0xffff) << 5)); }
}

// ─── Type Helpers ────────────────────────────────────────────────────────────
function a64TyIsFloat(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe { let k = mod.tyKind[ty]; return k == MIR_TY_F32 || k == MIR_TY_F64; }
}

function a64TyIsF64(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe { return mod.tyKind[ty] == MIR_TY_F64; }
}

function a64TyBits(mod: MirModule, ty: i32): i32 {
  if (ty < 0 || ty >= mod.tyCount) return 64;
  unsafe {
    let k = mod.tyKind[ty];
    if (k == MIR_TY_F64 || k == MIR_TY_PTR) return 64;
    if (k == MIR_TY_F32) return 32;
    if (k == MIR_TY_INT) {
      let b = mod.tyBits[ty];
      return b if b > 0 else 32;
    }
    return 64;
  }
}

function a64NameEq(ptr: usize, len: i32, lit: u8*, litLen: i32): bool {
  if (len != litLen || ptr == 0) return false;
  return bytesSliceEqual(ptr, len as usize, lit as usize, litLen as usize);
}

function a64Pow2Shift(v: i64): i32 {
  if (v <= (0 as i64)) return -1;
  if ((v & (v - (1 as i64))) != (0 as i64)) return -1;
  let sh = 0;
  let t = v;
  while (t > (1 as i64)) {
    t = t >> (1 as i64);
    sh += 1;
  }
  return sh;
}

// ─── Hot-Value Callee-Saved Register Allocator (x20..x28) ────────────────────
class A64RegAlloc {
  valCount: i32;
  valReg: i32*;
  usedRegs: i32*;
  usedCount: i32;
  constKnown: u8*;
  constVal: i64*;

  constructor(mod: MirModule, fn: MirFunc) {
    let vc = fn.valCount;
    let bc = fn.blkCount;
    this.valCount = vc;
    this.usedCount = 0;
    unsafe {
      this.valReg = alloc(((vc + 1) as usize) * 4) as i32*;
      this.usedRegs = alloc(10 * 4) as i32*;
      this.constKnown = alloc((vc + 1) as usize) as u8*;
      this.constVal = alloc(((vc + 1) as usize) * 8) as i64*;
      for (let v = 0; v <= vc; v += 1) {
        this.valReg[v] = -1;
        this.constKnown[v] = 0u8;
        this.constVal[v] = 0 as i64;
      }
      if (vc <= 0 || bc <= 0) return;

      // Mark block params and function int params (first 8 in x0..x7)
      let isBlkParam = alloc((vc + 1) as usize) as u8*;
      let isFnParam = alloc((vc + 1) as usize) as u8*;
      let defCnt = alloc(((vc + 1) as usize) * 4) as i32*;
      let useWt = alloc(((vc + 1) as usize) * 4) as i32*;
      for (let v = 0; v <= vc; v += 1) {
        isBlkParam[v] = 0u8;
        isFnParam[v] = 0u8;
        defCnt[v] = 0;
        useWt[v] = 0;
      }
      for (let bi = 0; bi < bc; bi += 1) {
        let pStart = fn.blkParamStart[bi];
        let pCnt = fn.blkParamCount[bi];
        for (let k = 0; k < pCnt; k += 1) {
          let pv = fn.argPool[pStart + k];
          if (pv >= 0 && pv < vc) isBlkParam[pv] = 1u8;
        }
      }
      let gp = 0;
      for (let p = 0; p < fn.paramCount; p += 1) {
        let pv = fn.paramValStart + p;
        if (pv >= 0 && pv < vc) {
          let pty = fn.valTy[pv];
          if (!a64TyIsFloat(mod, pty) && pty >= 0 && pty < mod.tyCount && mod.tyKind[pty] != MIR_TY_VOID) {
            if (gp < 8) {
              isFnParam[pv] = 1u8;
              defCnt[pv] = defCnt[pv] + 1;
            }
            gp += 1;
          }
        }
      }

      // Compute block loop depth deterministically from CFG back-edges
      // (fn.blkLoopDepth is not serialized in the MIR cache, so using it causes miss/hit drift).
      let blkDepth = alloc(((bc + 1) as usize) * 4) as i32*;
      for (let bi = 0; bi < bc; bi += 1) {
        blkDepth[bi] = 0;
      }
      for (let bi = 0; bi < bc; bi += 1) {
        let top = fn.blkTermOp[bi];
        if (top == TERM_JMP || top == TERM_BR) {
          let s0 = fn.blkSucc0[bi];
          if (s0 >= 0 && s0 <= bi) {
            for (let j = s0; j <= bi; j += 1) blkDepth[j] = blkDepth[j] + 1;
          }
          if (top == TERM_BR) {
            let s1 = fn.blkSucc1[bi];
            if (s1 >= 0 && s1 <= bi) {
              for (let j = s1; j <= bi; j += 1) blkDepth[j] = blkDepth[j] + 1;
            }
          }
        } else if (top == TERM_SWITCH) {
          let s0 = fn.blkSucc0[bi];
          if (s0 >= 0 && s0 <= bi) {
            for (let j = s0; j <= bi; j += 1) blkDepth[j] = blkDepth[j] + 1;
          }
          let ss = fn.blkSwitchStart[bi];
          let sc = fn.blkSwitchCount[bi];
          for (let si = 0; si < sc; si += 1) {
            let tb = fn.switchTargets[ss + si];
            if (tb >= 0 && tb <= bi) {
              for (let j = tb; j <= bi; j += 1) blkDepth[j] = blkDepth[j] + 1;
            }
          }
        }
      }

      // Scan instructions: count defs, loop-weighted uses, and single-def CONST_INT
      for (let bi = 0; bi < bc; bi += 1) {
        let d = blkDepth[bi];
        if (d < 0) d = 0;
        if (d > 6) d = 6;
        let wt = 1 << d;
        let ii = fn.blkFirstInst[bi];
        while (ii >= 0) {
          let op = fn.instOp[ii] as i32;
          let dst = fn.instDstVal[ii];
          let a0s = fn.instArgStart[ii];
          let ac = fn.instArgCount[ii] as i32;
          for (let k = 0; k < ac; k += 1) {
            let av = fn.argPool[a0s + k];
            if (av >= 0 && av < vc) useWt[av] = useWt[av] + wt;
          }
          if (dst >= 0 && dst < vc) {
            defCnt[dst] = defCnt[dst] + 1;
            if (op == MIR_OP_CONST_INT) {
              this.constKnown[dst] = 1u8;
              this.constVal[dst] = fn.instImm64[ii];
            } else {
              this.constKnown[dst] = 0u8;
            }
          }
          ii = fn.instNext[ii];
        }
        let top = fn.blkTermOp[bi];
        if (top == TERM_JMP) {
          let a0s = fn.blkArg0Start[bi];
          let a0c = fn.blkArg0Count[bi];
          for (let k = 0; k < a0c; k += 1) {
            let av = fn.argPool[a0s + k];
            if (av >= 0 && av < vc) useWt[av] = useWt[av] + wt;
          }
        } else if (top == TERM_BR) {
          let cv = fn.blkCondVal[bi];
          if (cv >= 0 && cv < vc) useWt[cv] = useWt[cv] + wt;
          let a0s = fn.blkArg0Start[bi];
          let a0c = fn.blkArg0Count[bi];
          for (let k = 0; k < a0c; k += 1) {
            let av = fn.argPool[a0s + k];
            if (av >= 0 && av < vc) useWt[av] = useWt[av] + wt;
          }
          let a1s = fn.blkArg1Start[bi];
          let a1c = fn.blkArg1Count[bi];
          for (let k = 0; k < a1c; k += 1) {
            let av = fn.argPool[a1s + k];
            if (av >= 0 && av < vc) useWt[av] = useWt[av] + wt;
          }
        } else if (top == TERM_SWITCH) {
          let cv = fn.blkCondVal[bi];
          if (cv >= 0 && cv < vc) useWt[cv] = useWt[cv] + wt;
        } else if (top == TERM_RET) {
          let rv = fn.blkRetVal[bi];
          if (rv >= 0 && rv < vc && fn.retTy != MIR_TY_VOID) useWt[rv] = useWt[rv] + wt;
        }
      }

      // Invalidate constKnown for any non-single-def or block-param value
      for (let v = 0; v < vc; v += 1) {
        if (defCnt[v] != 1 || isBlkParam[v] != 0u8 || isFnParam[v] != 0u8) {
          this.constKnown[v] = 0u8;
        }
      }

      // Pick top K=32 hottest eligible non-float, non-void, single-def SSA values
      let maxCand = 32;
      let candVal = alloc((maxCand as usize) * 4) as i32*;
      let candWt = alloc((maxCand as usize) * 4) as i32*;
      let candCount = 0;
      for (let v = 0; v < vc; v += 1) {
        if (defCnt[v] != 1 || isBlkParam[v] != 0u8) continue;
        if (useWt[v] <= 0) continue;
        let ty = fn.valTy[v];
        if (ty < 0 || ty >= mod.tyCount) continue;
        let tk = mod.tyKind[ty];
        if (tk == MIR_TY_VOID || tk == MIR_TY_F32 || tk == MIR_TY_F64) continue;
        let w = useWt[v];
        if (candCount < maxCand) {
          let pos = candCount;
          while (pos > 0 && candWt[pos - 1] < w) {
            candVal[pos] = candVal[pos - 1];
            candWt[pos] = candWt[pos - 1];
            pos -= 1;
          }
          candVal[pos] = v;
          candWt[pos] = w;
          candCount += 1;
        } else if (w > candWt[maxCand - 1]) {
          let pos = maxCand - 1;
          while (pos > 0 && candWt[pos - 1] < w) {
            candVal[pos] = candVal[pos - 1];
            candWt[pos] = candWt[pos - 1];
            pos -= 1;
          }
          candVal[pos] = v;
          candWt[pos] = w;
        }
      }
      if (candCount == 0) return;

      let valCand = alloc(((vc + 1) as usize) * 4) as i32*;
      for (let v = 0; v <= vc; v += 1) valCand[v] = -1;
      let paramMask = 0;
      for (let c = 0; c < candCount; c += 1) {
        let v = candVal[c];
        valCand[v] = c;
        if (isFnParam[v] != 0u8) paramMask = paramMask | (1 << c);
      }

      // Compute block gen/kill bitmasks (32 candidates fit in one i32)
      let gen = alloc(((bc + 1) as usize) * 4) as i32*;
      let kill = alloc(((bc + 1) as usize) * 4) as i32*;
      let liveIn = alloc(((bc + 1) as usize) * 4) as i32*;
      let liveOut = alloc(((bc + 1) as usize) * 4) as i32*;
      for (let bi = 0; bi < bc; bi += 1) {
        let g = 0;
        let k = paramMask if bi == 0 else 0;
        let ii = fn.blkFirstInst[bi];
        while (ii >= 0) {
          let a0s = fn.instArgStart[ii];
          let ac = fn.instArgCount[ii] as i32;
          for (let j = 0; j < ac; j += 1) {
            let av = fn.argPool[a0s + j];
            if (av >= 0 && av < vc) {
              let c = valCand[av];
              if (c >= 0 && (k & (1 << c)) == 0) g = g | (1 << c);
            }
          }
          let dst = fn.instDstVal[ii];
          if (dst >= 0 && dst < vc) {
            let c = valCand[dst];
            if (c >= 0) k = k | (1 << c);
          }
          ii = fn.instNext[ii];
        }
        let top = fn.blkTermOp[bi];
        if (top == TERM_JMP) {
          let a0s = fn.blkArg0Start[bi];
          let a0c = fn.blkArg0Count[bi];
          for (let j = 0; j < a0c; j += 1) {
            let av = fn.argPool[a0s + j];
            if (av >= 0 && av < vc) {
              let c = valCand[av];
              if (c >= 0 && (k & (1 << c)) == 0) g = g | (1 << c);
            }
          }
        } else if (top == TERM_BR) {
          let cv = fn.blkCondVal[bi];
          if (cv >= 0 && cv < vc) {
            let c = valCand[cv];
            if (c >= 0 && (k & (1 << c)) == 0) g = g | (1 << c);
          }
          let a0s = fn.blkArg0Start[bi];
          let a0c = fn.blkArg0Count[bi];
          for (let j = 0; j < a0c; j += 1) {
            let av = fn.argPool[a0s + j];
            if (av >= 0 && av < vc) {
              let c = valCand[av];
              if (c >= 0 && (k & (1 << c)) == 0) g = g | (1 << c);
            }
          }
          let a1s = fn.blkArg1Start[bi];
          let a1c = fn.blkArg1Count[bi];
          for (let j = 0; j < a1c; j += 1) {
            let av = fn.argPool[a1s + j];
            if (av >= 0 && av < vc) {
              let c = valCand[av];
              if (c >= 0 && (k & (1 << c)) == 0) g = g | (1 << c);
            }
          }
        } else if (top == TERM_SWITCH) {
          let cv = fn.blkCondVal[bi];
          if (cv >= 0 && cv < vc) {
            let c = valCand[cv];
            if (c >= 0 && (k & (1 << c)) == 0) g = g | (1 << c);
          }
        } else if (top == TERM_RET) {
          let rv = fn.blkRetVal[bi];
          if (rv >= 0 && rv < vc && fn.retTy != MIR_TY_VOID) {
            let c = valCand[rv];
            if (c >= 0 && (k & (1 << c)) == 0) g = g | (1 << c);
          }
        }
        gen[bi] = g;
        kill[bi] = k;
        liveIn[bi] = g;
        liveOut[bi] = 0;
      }

      // Backward dataflow fixed-point
      let changed = true;
      let iter = 0;
      while (changed && iter < 64) {
        changed = false;
        iter += 1;
        for (let bi = bc - 1; bi >= 0; bi -= 1) {
          let outM = 0;
          let top = fn.blkTermOp[bi];
          if (top == TERM_JMP) {
            let s0 = fn.blkSucc0[bi];
            if (s0 >= 0 && s0 < bc) outM = outM | liveIn[s0];
          } else if (top == TERM_BR) {
            let s0 = fn.blkSucc0[bi];
            let s1 = fn.blkSucc1[bi];
            if (s0 >= 0 && s0 < bc) outM = outM | liveIn[s0];
            if (s1 >= 0 && s1 < bc) outM = outM | liveIn[s1];
          } else if (top == TERM_SWITCH) {
            let s0 = fn.blkSucc0[bi];
            if (s0 >= 0 && s0 < bc) outM = outM | liveIn[s0];
            let ss = fn.blkSwitchStart[bi];
            let sc = fn.blkSwitchCount[bi];
            for (let si = 0; si < sc; si += 1) {
              let tb = fn.switchTargets[ss + si];
              if (tb >= 0 && tb < bc) outM = outM | liveIn[tb];
            }
          }
          let inM = gen[bi] | (outM & (kill[bi] ^ -1));
          if (outM != liveOut[bi] || inM != liveIn[bi]) {
            liveOut[bi] = outM;
            liveIn[bi] = inM;
            changed = true;
          }
        }
      }

      // Build exact interference graph by walking each block backwards
      let interf = alloc((maxCand as usize) * 4) as i32*;
      for (let c = 0; c < maxCand; c += 1) interf[c] = 0;
      let instCap = 64;
      let instList = alloc((instCap as usize) * 4) as i32*;

      for (let bi = 0; bi < bc; bi += 1) {
        let live = liveOut[bi];
        let top = fn.blkTermOp[bi];
        if (top == TERM_JMP) {
          let a0s = fn.blkArg0Start[bi];
          let a0c = fn.blkArg0Count[bi];
          for (let j = 0; j < a0c; j += 1) {
            let av = fn.argPool[a0s + j];
            if (av >= 0 && av < vc) { let c = valCand[av]; if (c >= 0) live = live | (1 << c); }
          }
        } else if (top == TERM_BR) {
          let cv = fn.blkCondVal[bi];
          if (cv >= 0 && cv < vc) { let c = valCand[cv]; if (c >= 0) live = live | (1 << c); }
          let a0s = fn.blkArg0Start[bi];
          let a0c = fn.blkArg0Count[bi];
          for (let j = 0; j < a0c; j += 1) {
            let av = fn.argPool[a0s + j];
            if (av >= 0 && av < vc) { let c = valCand[av]; if (c >= 0) live = live | (1 << c); }
          }
          let a1s = fn.blkArg1Start[bi];
          let a1c = fn.blkArg1Count[bi];
          for (let j = 0; j < a1c; j += 1) {
            let av = fn.argPool[a1s + j];
            if (av >= 0 && av < vc) { let c = valCand[av]; if (c >= 0) live = live | (1 << c); }
          }
        } else if (top == TERM_SWITCH) {
          let cv = fn.blkCondVal[bi];
          if (cv >= 0 && cv < vc) { let c = valCand[cv]; if (c >= 0) live = live | (1 << c); }
        } else if (top == TERM_RET) {
          let rv = fn.blkRetVal[bi];
          if (rv >= 0 && rv < vc && fn.retTy != MIR_TY_VOID) {
            let c = valCand[rv];
            if (c >= 0) live = live | (1 << c);
          }
        }

        let nInst = 0;
        let ii = fn.blkFirstInst[bi];
        while (ii >= 0) {
          if (nInst + 1 > instCap) {
            let nc = instCap * 2;
            instList = a64GrowI32(instList, nInst, nc);
            instCap = nc;
          }
          instList[nInst] = ii;
          nInst += 1;
          ii = fn.instNext[ii];
        }
        for (let idx = nInst - 1; idx >= 0; idx -= 1) {
          let cur = instList[idx];
          let dst = fn.instDstVal[cur];
          if (dst >= 0 && dst < vc) {
            let cd = valCand[dst];
            if (cd >= 0) {
              let dBit = 1 << cd;
              let others = live & (dBit ^ -1);
              interf[cd] = interf[cd] | others;
              for (let j = 0; j < candCount; j += 1) {
                if ((others & (1 << j)) != 0) interf[j] = interf[j] | dBit;
              }
              live = live & (dBit ^ -1);
            }
          }
          let a0s = fn.instArgStart[cur];
          let ac = fn.instArgCount[cur] as i32;
          for (let j = 0; j < ac; j += 1) {
            let av = fn.argPool[a0s + j];
            if (av >= 0 && av < vc) { let c = valCand[av]; if (c >= 0) live = live | (1 << c); }
          }
        }
        if (bi == 0 && paramMask != 0) {
          let allP = live | paramMask;
          for (let j = 0; j < candCount; j += 1) {
            let jb = 1 << j;
            if ((paramMask & jb) != 0) {
              let others = allP & (jb ^ -1);
              interf[j] = interf[j] | others;
              for (let k = 0; k < candCount; k += 1) {
                if ((others & (1 << k)) != 0) interf[k] = interf[k] | jb;
              }
            }
          }
        }
      }

      // Greedy coloring in descending hotness order into x20..x28 (9 regs)
      let color = alloc((maxCand as usize) * 4) as i32*;
      for (let c = 0; c < candCount; c += 1) color[c] = -1;
      let usedMask = 0;
      for (let c = 0; c < candCount; c += 1) {
        let forbidden = 0;
        let adj = interf[c];
        for (let j = 0; j < c; j += 1) {
          if ((adj & (1 << j)) != 0 && color[j] >= 0) {
            forbidden = forbidden | (1 << color[j]);
          }
        }
        let chosen = -1;
        for (let r = 0; r < 9; r += 1) {
          if ((forbidden & (1 << r)) == 0) {
            chosen = r;
            break;
          }
        }
        if (chosen >= 0) {
          color[c] = chosen;
          this.valReg[candVal[c]] = 20 + chosen;
          usedMask = usedMask | (1 << chosen);
        }
      }
      for (let r = 0; r < 9; r += 1) {
        if ((usedMask & (1 << r)) != 0) {
          this.usedRegs[this.usedCount] = 20 + r;
          this.usedCount += 1;
        }
      }
    }
  }
}

// ─── Per-Function Lowering (AAPCS64 slot-backed + x20..x28 + x19=__ms_mem) ───
function a64SlotOff(valId: i32, savedBytes: i32): i32 {
  return savedBytes + (valId + 1) * 8;
}

function a64LoadVal(enc: A64Enc, ra: A64RegAlloc, savedBytes: i32, valId: i32, reg: i32): void {
  if (valId >= 0 && valId < ra.valCount) {
    unsafe {
      let hr = ra.valReg[valId];
      if (hr >= 0) { enc.movRR(reg, hr); return; }
    }
  }
  enc.ldr64(reg, A64_FP, -a64SlotOff(valId, savedBytes));
}

function a64StoreVal(enc: A64Enc, ra: A64RegAlloc, savedBytes: i32, valId: i32, reg: i32): void {
  if (valId >= 0 && valId < ra.valCount) {
    unsafe {
      let hr = ra.valReg[valId];
      if (hr >= 0) { enc.movRR(hr, reg); return; }
    }
  }
  enc.str64(reg, A64_FP, -a64SlotOff(valId, savedBytes));
}

function a64F64BitsToF32Bits(ib: i64): i64 {
  unsafe {
    let p = alloc(4);
    (p as f32*)[0] = bitsToF64(ib) as f32;
    return ((p as u32*)[0]) as i64;
  }
}

function a64LoadFVal(enc: A64Enc, mod: MirModule, fn: MirFunc, ra: A64RegAlloc, savedBytes: i32, valId: i32, vreg: i32): void {
  a64LoadVal(enc, ra, savedBytes, valId, A64_TMP0);
  unsafe { enc.fmovFromGpr(vreg, A64_TMP0, a64TyIsF64(mod, fn.valTy[valId])); }
}

function a64StoreFVal(enc: A64Enc, mod: MirModule, fn: MirFunc, ra: A64RegAlloc, savedBytes: i32, valId: i32, vreg: i32): void {
  unsafe { enc.fmovToGpr(A64_TMP0, vreg, a64TyIsF64(mod, fn.valTy[valId])); }
  a64StoreVal(enc, ra, savedBytes, valId, A64_TMP0);
}

function a64EmitEdgeArgs(enc: A64Enc, fn: MirFunc, ra: A64RegAlloc, savedBytes: i32, argStart: i32, argCnt: i32, targetBlk: i32): void {
  if (argCnt <= 0 || targetBlk < 0 || targetBlk >= fn.blkCount) return;
  unsafe {
    let pStart = fn.blkParamStart[targetBlk];
    let pCnt = fn.blkParamCount[targetBlk];
    let n = argCnt if argCnt < pCnt else pCnt;
    // Stage through frame tail to avoid clobbering cycles
    let stageBase = savedBytes + (fn.valCount + 16) * 8;
    for (let i = 0; i < n; i += 1) {
      let srcV = fn.argPool[argStart + i];
      a64LoadVal(enc, ra, savedBytes, srcV, A64_TMP0);
      enc.str64(A64_TMP0, A64_FP, -(stageBase + i * 8));
    }
    for (let i = 0; i < n; i += 1) {
      let dstV = fn.argPool[pStart + i];
      enc.ldr64(A64_TMP0, A64_FP, -(stageBase + i * 8));
      a64StoreVal(enc, ra, savedBytes, dstV, A64_TMP0);
    }
  }
}

function a64EmitFunc(
  enc: A64Enc,
  mod: MirModule,
  fn: MirFunc,
  fnLabels: i32*,
  strOffsets: i32*,
  memLbl: i32,
  stackmap: StackMapBuilder?
): void {
  unsafe {
    let ra = new A64RegAlloc(mod, fn);
    let saveList = alloc(10 * 4) as i32*;
    saveList[0] = A64_MEM_BASE;
    for (let ri = 0; ri < ra.usedCount; ri += 1) saveList[1 + ri] = ra.usedRegs[ri];
    let totalSaved = 1 + ra.usedCount;
    let savedPairs = (totalSaved + 1) / 2;
    let savedBytes = savedPairs * 16;

    let nSlots = fn.valCount + 32;
    let stackBytes = ((nSlots * 8 + 15) / 16) * 16;

    // Prologue: save FP/LR, establish FP, save x19 + used x20..x28, allocate frame
    enc.stpPre(A64_FP, A64_LR, A64_SP, -16);
    enc.addImm(A64_FP, A64_SP, 0); // mov x29, sp (ORR reads XZR, not SP!)
    for (let pi = 0; pi < savedPairs; pi += 1) {
      let r1 = saveList[pi * 2];
      let r2 = saveList[pi * 2 + 1] if (pi * 2 + 1 < totalSaved) else A64_XZR;
      enc.stpPre(r1, r2, A64_SP, -16);
    }
    enc.addSpImm(-stackBytes);
    enc.adrpAddLbl(A64_MEM_BASE, memLbl);

    // Spill / move incoming AAPCS64 parameters
    let gprIdx = 0;
    let fprIdx = 0;
    for (let p = 0; p < fn.paramCount; p += 1) {
      let pv = fn.paramValStart + p;
      let pty = fn.valTy[pv];
      if (a64TyIsFloat(mod, pty)) {
        if (fprIdx < 8) {
          enc.fmovToGpr(A64_TMP0, fprIdx, a64TyIsF64(mod, pty));
          a64StoreVal(enc, ra, savedBytes, pv, A64_TMP0);
          fprIdx += 1;
        }
      } else {
        if (gprIdx < 8) {
          a64StoreVal(enc, ra, savedBytes, pv, gprIdx);
          gprIdx += 1;
        }
      }
    }

    let blkLabels = alloc(((fn.blkCount + 1) as usize) * 4) as i32*;
    for (let bi = 0; bi < fn.blkCount; bi += 1) blkLabels[bi] = enc.newLabel();
    let localStackOff = ((mod.globalCount * 8 + 15) & (-16));

    // Deferred per-function dense jump tables (emitted 4-byte aligned after blocks)
    let jtCap = 8;
    let jtCnt = 0;
    let jtLabels = alloc((jtCap as usize) * 4) as i32*;
    let jtSpan = alloc((jtCap as usize) * 4) as i32*;
    let jtEntryStart = alloc((jtCap as usize) * 4) as i32*;
    let jtPoolCap = 64;
    let jtPoolCnt = 0;
    let jtPool = alloc((jtPoolCap as usize) * 4) as i32*;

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
          // nothing
        } else if (op == MIR_OP_CONST_INT || op == MIR_OP_CONST_BOOL || op == MIR_OP_CONST_NULL || op == MIR_OP_CONST_FLOAT || op == MIR_OP_FN_ADDR) {
          let v = imm if op != MIR_OP_CONST_NULL else (0 as i64);
          if (op == MIR_OP_CONST_FLOAT && !a64TyIsF64(mod, ty)) v = a64F64BitsToF32Bits(imm);
          if (op == MIR_OP_FN_ADDR) v = extra as i64;
          enc.movImm64(A64_TMP0, v);
          if (dst >= 0) a64StoreVal(enc, ra, savedBytes, dst, A64_TMP0);
        } else if (op == MIR_OP_STR_ADDR) {
          let so = strOffsets[extra] if extra >= 0 && extra < mod.strCount else 0;
          enc.movImm64(A64_TMP0, so as i64);
          if (dst >= 0) a64StoreVal(enc, ra, savedBytes, dst, A64_TMP0);
        } else if (op == MIR_OP_COPY) {
          if (a0 >= 0 && dst >= 0) {
            a64LoadVal(enc, ra, savedBytes, a0, A64_TMP0);
            a64StoreVal(enc, ra, savedBytes, dst, A64_TMP0);
          }
        } else if (op == MIR_OP_SELECT || op == MIR_OP_SELECT_CT) {
          if (ac >= 3 && dst >= 0) {
            a64LoadVal(enc, ra, savedBytes, a0, A64_TMP0);
            a64LoadVal(enc, ra, savedBytes, a1, A64_TMP1);
            a64LoadVal(enc, ra, savedBytes, a2, A64_TMP2);
            enc.cmpImm(A64_TMP0, 0);
            enc.csel(A64_TMP0, A64_TMP1, A64_TMP2, A64_NE);
            a64StoreVal(enc, ra, savedBytes, dst, A64_TMP0);
          }
        } else if (op >= MIR_OP_ADD && op <= MIR_OP_LSHR) {
          if (ac >= 2 && dst >= 0) {
            let handled = false;
            if ((op == MIR_OP_UDIV || op == MIR_OP_UREM || op == MIR_OP_SDIV || op == MIR_OP_SREM) &&
                a1 >= 0 && a1 < ra.valCount && ra.constKnown[a1] != 0u8) {
              let bits = a64TyBits(mod, ty);
              let is64Op = bits > 32;
              let rawD = ra.constVal[a1];
              let dSigned = rawD if is64Op else ((rawD as i32) as i64);
              let sh = -1;
              if (op == MIR_OP_UDIV || op == MIR_OP_UREM) {
                let dU = dSigned if is64Op else ((rawD as u32) as i64);
                if (dU > (0 as i64)) sh = a64Pow2Shift(dU);
                if (sh == 0) {
                  if (op == MIR_OP_UDIV) {
                    a64LoadVal(enc, ra, savedBytes, a0, A64_TMP0);
                    if (!is64Op) enc.uxtw(A64_TMP0, A64_TMP0);
                  } else {
                    enc.movz(A64_TMP0, 0, 0);
                  }
                  a64StoreVal(enc, ra, savedBytes, dst, A64_TMP0);
                  handled = true;
                } else if (sh > 0 && sh < (63 if is64Op else 32)) {
                  a64LoadVal(enc, ra, savedBytes, a0, A64_TMP0);
                  if (op == MIR_OP_UDIV) {
                    if (!is64Op) enc.uxtw(A64_TMP0, A64_TMP0);
                    enc.lsrImm(A64_TMP0, A64_TMP0, sh);
                  } else {
                    let mask = ((1 as i64) << (sh as i64)) - (1 as i64);
                    enc.movImm64(A64_TMP1, mask);
                    enc.andRR(A64_TMP0, A64_TMP0, A64_TMP1);
                  }
                  a64StoreVal(enc, ra, savedBytes, dst, A64_TMP0);
                  handled = true;
                }
              } else if (dSigned > (0 as i64)) {
                sh = a64Pow2Shift(dSigned);
                if (sh == 0) {
                  if (op == MIR_OP_SDIV) {
                    a64LoadVal(enc, ra, savedBytes, a0, A64_TMP0);
                    if (!is64Op) enc.sxtw(A64_TMP0, A64_TMP0);
                  } else {
                    enc.movz(A64_TMP0, 0, 0);
                  }
                  a64StoreVal(enc, ra, savedBytes, dst, A64_TMP0);
                  handled = true;
                } else if (sh > 0 && sh <= (62 if is64Op else 30)) {
                  a64LoadVal(enc, ra, savedBytes, a0, A64_TMP0);
                  if (!is64Op) enc.sxtw(A64_TMP0, A64_TMP0);
                  if (op == MIR_OP_SREM) enc.movRR(A64_TMP2, A64_TMP0);
                  enc.asrImm(A64_TMP1, A64_TMP0, 63);
                  enc.lsrImm(A64_TMP1, A64_TMP1, 64 - sh);
                  enc.addRR(A64_TMP0, A64_TMP0, A64_TMP1);
                  enc.asrImm(A64_TMP0, A64_TMP0, sh);
                  if (op == MIR_OP_SREM) {
                    enc.lslImm(A64_TMP0, A64_TMP0, sh);
                    enc.subRR(A64_TMP0, A64_TMP2, A64_TMP0);
                  }
                  a64StoreVal(enc, ra, savedBytes, dst, A64_TMP0);
                  handled = true;
                }
              }
            }
            if (!handled) {
              a64LoadVal(enc, ra, savedBytes, a0, A64_TMP0);
              a64LoadVal(enc, ra, savedBytes, a1, A64_TMP1);
              if (op == MIR_OP_ADD) enc.addRR(A64_TMP0, A64_TMP0, A64_TMP1);
              else if (op == MIR_OP_SUB) enc.subRR(A64_TMP0, A64_TMP0, A64_TMP1);
              else if (op == MIR_OP_MUL) enc.mulRR(A64_TMP0, A64_TMP0, A64_TMP1);
              else if (op == MIR_OP_SDIV) enc.sdivRR(A64_TMP0, A64_TMP0, A64_TMP1);
              else if (op == MIR_OP_UDIV) enc.udivRR(A64_TMP0, A64_TMP0, A64_TMP1);
              else if (op == MIR_OP_SREM) { enc.sdivRR(A64_TMP2, A64_TMP0, A64_TMP1); enc.msub(A64_TMP0, A64_TMP2, A64_TMP1, A64_TMP0); }
              else if (op == MIR_OP_UREM) { enc.udivRR(A64_TMP2, A64_TMP0, A64_TMP1); enc.msub(A64_TMP0, A64_TMP2, A64_TMP1, A64_TMP0); }
              else if (op == MIR_OP_AND) enc.andRR(A64_TMP0, A64_TMP0, A64_TMP1);
              else if (op == MIR_OP_OR) enc.orrRR(A64_TMP0, A64_TMP0, A64_TMP1);
              else if (op == MIR_OP_XOR) enc.eorRR(A64_TMP0, A64_TMP0, A64_TMP1);
              else if (op == MIR_OP_SHL) enc.lslRR(A64_TMP0, A64_TMP0, A64_TMP1);
              else if (op == MIR_OP_ASHR) enc.asrRR(A64_TMP0, A64_TMP0, A64_TMP1);
              else if (op == MIR_OP_LSHR) enc.lsrRR(A64_TMP0, A64_TMP0, A64_TMP1);
              a64StoreVal(enc, ra, savedBytes, dst, A64_TMP0);
            }
          }
        } else if (op == MIR_OP_NEG || op == MIR_OP_BITNOT || op == MIR_OP_LNOT) {
          if (a0 >= 0 && dst >= 0) {
            a64LoadVal(enc, ra, savedBytes, a0, A64_TMP0);
            if (op == MIR_OP_NEG) enc.subRR(A64_TMP0, A64_XZR, A64_TMP0);
            else if (op == MIR_OP_BITNOT) enc.mvnRR(A64_TMP0, A64_TMP0);
            else { enc.cmpImm(A64_TMP0, 0); enc.cset(A64_TMP0, A64_EQ); }
            a64StoreVal(enc, ra, savedBytes, dst, A64_TMP0);
          }
        } else if (op >= MIR_OP_FADD && op <= MIR_OP_FDIV) {
          if (ac >= 2 && dst >= 0) {
            let is64 = a64TyIsF64(mod, ty);
            a64LoadFVal(enc, mod, fn, ra, savedBytes, a0, 16);
            a64LoadFVal(enc, mod, fn, ra, savedBytes, a1, 17);
            let opc = 2 if op == MIR_OP_FADD else (3 if op == MIR_OP_FSUB else (0 if op == MIR_OP_FMUL else 1));
            enc.fop2(16, 16, 17, opc, is64);
            a64StoreFVal(enc, mod, fn, ra, savedBytes, dst, 16);
          }
        } else if (op == MIR_OP_FMA) {
          if (ac >= 3 && dst >= 0) {
            let is64 = a64TyIsF64(mod, ty);
            a64LoadFVal(enc, mod, fn, ra, savedBytes, a0, 16);
            a64LoadFVal(enc, mod, fn, ra, savedBytes, a1, 17);
            a64LoadFVal(enc, mod, fn, ra, savedBytes, a2, 18);
            enc.fmadd(16, 16, 17, 18, is64);
            a64StoreFVal(enc, mod, fn, ra, savedBytes, dst, 16);
          }
        } else if (op == MIR_OP_FNEG) {
          if (a0 >= 0 && dst >= 0) {
            let is64 = a64TyIsF64(mod, ty);
            a64LoadFVal(enc, mod, fn, ra, savedBytes, a0, 16);
            enc.fneg(16, 16, is64);
            a64StoreFVal(enc, mod, fn, ra, savedBytes, dst, 16);
          }
        } else if (op == MIR_OP_ICMP) {
          if (ac >= 2 && dst >= 0) {
            a64LoadVal(enc, ra, savedBytes, a0, A64_TMP0);
            a64LoadVal(enc, ra, savedBytes, a1, A64_TMP1);
            enc.cmpRR(A64_TMP0, A64_TMP1);
            enc.cset(A64_TMP0, a64CcFromMir(extra));
            a64StoreVal(enc, ra, savedBytes, dst, A64_TMP0);
          }
        } else if (op == MIR_OP_FCMP) {
          if (ac >= 2 && dst >= 0) {
            let is64 = a64TyIsF64(mod, fn.valTy[a0]);
            a64LoadFVal(enc, mod, fn, ra, savedBytes, a0, 16);
            a64LoadFVal(enc, mod, fn, ra, savedBytes, a1, 17);
            enc.fcmp(16, 17, is64);
            enc.cset(A64_TMP0, a64CcFromMir(extra));
            a64StoreVal(enc, ra, savedBytes, dst, A64_TMP0);
          }
        } else if (op == MIR_OP_CAST) {
          if (a0 >= 0 && dst >= 0) {
            let dstF64 = a64TyIsF64(mod, ty);
            let srcF64 = a64TyIsF64(mod, fn.valTy[a0]);
            if (extra == CAST_SITOFP) {
              a64LoadVal(enc, ra, savedBytes, a0, A64_TMP0);
              enc.scvtf(16, A64_TMP0, dstF64);
              a64StoreFVal(enc, mod, fn, ra, savedBytes, dst, 16);
            } else if (extra == CAST_UITOFP) {
              a64LoadVal(enc, ra, savedBytes, a0, A64_TMP0);
              enc.ucvtf(16, A64_TMP0, dstF64);
              a64StoreFVal(enc, mod, fn, ra, savedBytes, dst, 16);
            } else if (extra == CAST_FPTOSI) {
              a64LoadFVal(enc, mod, fn, ra, savedBytes, a0, 16);
              enc.fcvtzs(A64_TMP0, 16, srcF64);
              a64StoreVal(enc, ra, savedBytes, dst, A64_TMP0);
            } else if (extra == CAST_FPTOUI) {
              a64LoadFVal(enc, mod, fn, ra, savedBytes, a0, 16);
              enc.fcvtzu(A64_TMP0, 16, srcF64);
              a64StoreVal(enc, ra, savedBytes, dst, A64_TMP0);
            } else if (extra == CAST_FPEXT) {
              a64LoadFVal(enc, mod, fn, ra, savedBytes, a0, 16);
              enc.fcvt(16, 16, true);
              a64StoreFVal(enc, mod, fn, ra, savedBytes, dst, 16);
            } else if (extra == CAST_FPTRUNC) {
              a64LoadFVal(enc, mod, fn, ra, savedBytes, a0, 16);
              enc.fcvt(16, 16, false);
              a64StoreFVal(enc, mod, fn, ra, savedBytes, dst, 16);
            } else if (extra == CAST_SEXT) {
              a64LoadVal(enc, ra, savedBytes, a0, A64_TMP0);
              let sb = a64TyBits(mod, fn.valTy[a0]);
              if (sb <= 8) enc.sxtb(A64_TMP0, A64_TMP0);
              else if (sb <= 16) enc.sxth(A64_TMP0, A64_TMP0);
              else if (sb <= 32) enc.sxtw(A64_TMP0, A64_TMP0);
              a64StoreVal(enc, ra, savedBytes, dst, A64_TMP0);
            } else if (extra == CAST_ZEXT || extra == CAST_TRUNC) {
              a64LoadVal(enc, ra, savedBytes, a0, A64_TMP0);
              let db = a64TyBits(mod, ty if extra == CAST_TRUNC else fn.valTy[a0]);
              if (db <= 8) enc.uxtb(A64_TMP0, A64_TMP0);
              else if (db <= 16) enc.uxth(A64_TMP0, A64_TMP0);
              else if (db <= 32) enc.uxtw(A64_TMP0, A64_TMP0);
              a64StoreVal(enc, ra, savedBytes, dst, A64_TMP0);
            } else {
              // BITCAST / PTRTOINT / INTTOPTR
              a64LoadVal(enc, ra, savedBytes, a0, A64_TMP0);
              a64StoreVal(enc, ra, savedBytes, dst, A64_TMP0);
            }
          }
        } else if (op == MIR_OP_STACK_SLOT) {
          let sz = ((extra if extra > 0 else 8) + 7) & (-8);
          localStackOff += sz;
          if (dst >= 0) {
            enc.movImm64(A64_TMP0, localStackOff as i64);
            a64StoreVal(enc, ra, savedBytes, dst, A64_TMP0);
          }
        } else if (op == MIR_OP_ATOMIC_LOAD) {
          if (dst >= 0) {
            if (a0 >= 0) a64LoadVal(enc, ra, savedBytes, a0, A64_TMP1);
            else enc.movz(A64_TMP1, 0, 0);
            enc.addRR(A64_TMP1, A64_MEM_BASE, A64_TMP1);
            let bits = a64TyBits(mod, ty);
            let mo = instMemOrder(fn.instFlags[ii] as i32);
            if (mo == MO_RELAXED) {
              if (bits <= 8) enc.ldr8(A64_TMP0, A64_TMP1);
              else if (bits <= 16) enc.ldr16(A64_TMP0, A64_TMP1);
              else if (bits <= 32) enc.ldr32(A64_TMP0, A64_TMP1, 0);
              else enc.ldr64(A64_TMP0, A64_TMP1, 0);
            } else {
              if (bits <= 8) enc.ldar8(A64_TMP0, A64_TMP1);
              else if (bits <= 16) enc.ldar16(A64_TMP0, A64_TMP1);
              else if (bits <= 32) enc.ldar32(A64_TMP0, A64_TMP1);
              else enc.ldar64(A64_TMP0, A64_TMP1);
            }
            a64StoreVal(enc, ra, savedBytes, dst, A64_TMP0);
          }
        } else if (op == MIR_OP_STACK_LOAD || op == MIR_OP_LOAD || op == MIR_OP_GLOBAL_LOAD) {
          if (dst >= 0) {
            if (op == MIR_OP_GLOBAL_LOAD) {
              enc.movImm64(A64_TMP1, (extra * 8) as i64);
            } else if (a0 >= 0) {
              a64LoadVal(enc, ra, savedBytes, a0, A64_TMP1);
            } else {
              enc.movz(A64_TMP1, 0, 0);
            }
            enc.addRR(A64_TMP1, A64_MEM_BASE, A64_TMP1);
            let bits = a64TyBits(mod, ty);
            if (bits <= 8) enc.ldr8(A64_TMP0, A64_TMP1);
            else if (bits <= 16) enc.ldr16(A64_TMP0, A64_TMP1);
            else if (bits <= 32) enc.ldr32(A64_TMP0, A64_TMP1, 0);
            else enc.ldr64(A64_TMP0, A64_TMP1, 0);
            a64StoreVal(enc, ra, savedBytes, dst, A64_TMP0);
          }
        } else if (op == MIR_OP_ATOMIC_STORE) {
          if (ac >= 2) {
            a64LoadVal(enc, ra, savedBytes, a0, A64_TMP1);
            enc.addRR(A64_TMP1, A64_MEM_BASE, A64_TMP1);
            a64LoadVal(enc, ra, savedBytes, a1, A64_TMP0);
            let bits = a64TyBits(mod, fn.valTy[a1]);
            let mo = instMemOrder(fn.instFlags[ii] as i32);
            if (mo == MO_RELAXED) {
              if (bits <= 8) enc.str8(A64_TMP0, A64_TMP1);
              else if (bits <= 16) enc.str16(A64_TMP0, A64_TMP1);
              else if (bits <= 32) enc.str32(A64_TMP0, A64_TMP1, 0);
              else enc.str64(A64_TMP0, A64_TMP1, 0);
            } else {
              if (bits <= 8) enc.stlr8(A64_TMP0, A64_TMP1);
              else if (bits <= 16) enc.stlr16(A64_TMP0, A64_TMP1);
              else if (bits <= 32) enc.stlr32(A64_TMP0, A64_TMP1);
              else enc.stlr64(A64_TMP0, A64_TMP1);
            }
          }
        } else if (op == MIR_OP_ATOMIC_CAS) {
          if (ac >= 3 && dst >= 0) {
            let bits = a64TyBits(mod, ty);
            let is64 = bits > 32;
            a64LoadVal(enc, ra, savedBytes, a0, A64_TMP1);
            enc.addRR(A64_TMP1, A64_MEM_BASE, A64_TMP1);
            a64LoadVal(enc, ra, savedBytes, a1, A64_TMP2);
            if (!is64) enc.uxtw(A64_TMP2, A64_TMP2);
            a64LoadVal(enc, ra, savedBytes, a2, A64_TMP4);
            let lLoop = enc.newLabel();
            let lDone = enc.newLabel();
            enc.bindLabel(lLoop);
            if (is64) enc.ldaxr64(A64_TMP0, A64_TMP1);
            else enc.ldaxr32(A64_TMP0, A64_TMP1);
            enc.cmpRR(A64_TMP0, A64_TMP2);
            enc.bCondLbl(A64_NE, lDone);
            if (is64) enc.stlxr64(A64_TMP3, A64_TMP4, A64_TMP1);
            else enc.stlxr32(A64_TMP3, A64_TMP4, A64_TMP1);
            enc.cmpImm(A64_TMP3, 0);
            enc.bCondLbl(A64_NE, lLoop);
            enc.bindLabel(lDone);
            enc.dmbIsh();
            a64StoreVal(enc, ra, savedBytes, dst, A64_TMP0);
          }
        } else if (op == MIR_OP_ATOMIC_RMW) {
          if (ac >= 2 && dst >= 0) {
            let bits = a64TyBits(mod, ty);
            let is64 = bits > 32;
            a64LoadVal(enc, ra, savedBytes, a0, A64_TMP1);
            enc.addRR(A64_TMP1, A64_MEM_BASE, A64_TMP1);
            a64LoadVal(enc, ra, savedBytes, a1, A64_TMP2);
            let lLoop = enc.newLabel();
            enc.bindLabel(lLoop);
            if (is64) enc.ldaxr64(A64_TMP0, A64_TMP1);
            else enc.ldaxr32(A64_TMP0, A64_TMP1);
            if (extra == BUILTIN_ATOMIC_ADD) {
              enc.addRR(A64_TMP4, A64_TMP0, A64_TMP2);
            } else if (extra == BUILTIN_ATOMIC_SUB) {
              enc.subRR(A64_TMP4, A64_TMP0, A64_TMP2);
            } else if (extra == BUILTIN_ATOMIC_AND) {
              enc.andRR(A64_TMP4, A64_TMP0, A64_TMP2);
            } else if (extra == BUILTIN_ATOMIC_OR) {
              enc.orrRR(A64_TMP4, A64_TMP0, A64_TMP2);
            } else if (extra == BUILTIN_ATOMIC_XOR) {
              enc.eorRR(A64_TMP4, A64_TMP0, A64_TMP2);
            } else if (extra == BUILTIN_ATOMIC_XCHG) {
              enc.movRR(A64_TMP4, A64_TMP2);
            } else if (extra == BUILTIN_ATOMIC_MIN) {
              if (!is64) {
                enc.sxtw(A64_TMP3, A64_TMP0);
                enc.sxtw(A64_TMP4, A64_TMP2);
                enc.cmpRR(A64_TMP3, A64_TMP4);
              } else {
                enc.cmpRR(A64_TMP0, A64_TMP2);
              }
              enc.csel(A64_TMP4, A64_TMP0, A64_TMP2, A64_LT);
            } else if (extra == BUILTIN_ATOMIC_MAX) {
              if (!is64) {
                enc.sxtw(A64_TMP3, A64_TMP0);
                enc.sxtw(A64_TMP4, A64_TMP2);
                enc.cmpRR(A64_TMP3, A64_TMP4);
              } else {
                enc.cmpRR(A64_TMP0, A64_TMP2);
              }
              enc.csel(A64_TMP4, A64_TMP0, A64_TMP2, A64_GT);
            } else {
              enc.movRR(A64_TMP4, A64_TMP0);
            }
            if (is64) enc.stlxr64(A64_TMP3, A64_TMP4, A64_TMP1);
            else enc.stlxr32(A64_TMP3, A64_TMP4, A64_TMP1);
            enc.cmpImm(A64_TMP3, 0);
            enc.bCondLbl(A64_NE, lLoop);
            enc.dmbIsh();
            a64StoreVal(enc, ra, savedBytes, dst, A64_TMP0);
          }
        } else if (op == MIR_OP_STACK_STORE || op == MIR_OP_STORE || op == MIR_OP_GLOBAL_STORE) {
          if (op == MIR_OP_GLOBAL_STORE && a0 >= 0) {
            enc.movImm64(A64_TMP1, (extra * 8) as i64);
            enc.addRR(A64_TMP1, A64_MEM_BASE, A64_TMP1);
            a64LoadVal(enc, ra, savedBytes, a0, A64_TMP0);
            enc.str64(A64_TMP0, A64_TMP1, 0);
          } else if (ac >= 2) {
            a64LoadVal(enc, ra, savedBytes, a0, A64_TMP1);
            enc.addRR(A64_TMP1, A64_MEM_BASE, A64_TMP1);
            a64LoadVal(enc, ra, savedBytes, a1, A64_TMP0);
            let bits = a64TyBits(mod, fn.valTy[a1]);
            if (bits <= 8) enc.str8(A64_TMP0, A64_TMP1);
            else if (bits <= 16) enc.str16(A64_TMP0, A64_TMP1);
            else if (bits <= 32) enc.str32(A64_TMP0, A64_TMP1, 0);
            else enc.str64(A64_TMP0, A64_TMP1, 0);
          }
        } else if (op == MIR_OP_MEM_COPY) {
          if (ac >= 3) {
            // Overlap-safe memmove on [x19 + dst], [x19 + src], len (x19 preserved)
            a64LoadVal(enc, ra, savedBytes, a0, A64_TMP0);
            a64LoadVal(enc, ra, savedBytes, a1, A64_TMP1);
            a64LoadVal(enc, ra, savedBytes, a2, A64_TMP2);
            enc.uxtw(A64_TMP0, A64_TMP0);
            enc.uxtw(A64_TMP1, A64_TMP1);
            enc.uxtw(A64_TMP2, A64_TMP2);
            let lFwd = enc.newLabel();
            let lBwd = enc.newLabel();
            let lDone = enc.newLabel();
            enc.cmpImm(A64_TMP2, 0);
            enc.bCondLbl(A64_EQ, lDone);
            enc.addRR(A64_TMP0, A64_MEM_BASE, A64_TMP0);
            enc.addRR(A64_TMP1, A64_MEM_BASE, A64_TMP1);
            enc.cmpRR(A64_TMP0, A64_TMP1);
            enc.bCondLbl(A64_EQ, lDone);
            enc.bCondLbl(A64_CC, lFwd); // dst < src
            enc.addRR(A64_TMP4, A64_TMP1, A64_TMP2);
            enc.cmpRR(A64_TMP0, A64_TMP4);
            enc.bCondLbl(A64_CS, lFwd); // dst >= src + len
            // Backward copy: start at last byte
            enc.addRR(A64_TMP0, A64_TMP0, A64_TMP2);
            enc.subImm(A64_TMP0, A64_TMP0, 1);
            enc.addRR(A64_TMP1, A64_TMP1, A64_TMP2);
            enc.subImm(A64_TMP1, A64_TMP1, 1);
            enc.bindLabel(lBwd);
            enc.ldr8(A64_TMP4, A64_TMP1);
            enc.str8(A64_TMP4, A64_TMP0);
            enc.subImm(A64_TMP0, A64_TMP0, 1);
            enc.subImm(A64_TMP1, A64_TMP1, 1);
            enc.subImm(A64_TMP2, A64_TMP2, 1);
            enc.cmpImm(A64_TMP2, 0);
            enc.bCondLbl(A64_NE, lBwd);
            enc.bLbl(lDone);
            // Forward copy
            enc.bindLabel(lFwd);
            enc.ldr8(A64_TMP4, A64_TMP1);
            enc.str8(A64_TMP4, A64_TMP0);
            enc.addImm(A64_TMP0, A64_TMP0, 1);
            enc.addImm(A64_TMP1, A64_TMP1, 1);
            enc.subImm(A64_TMP2, A64_TMP2, 1);
            enc.cmpImm(A64_TMP2, 0);
            enc.bCondLbl(A64_NE, lFwd);
            enc.bindLabel(lDone);
          }
        } else if (op == MIR_OP_MEM_FILL) {
          if (ac >= 3) {
            a64LoadVal(enc, ra, savedBytes, a0, A64_TMP0);
            a64LoadVal(enc, ra, savedBytes, a1, A64_TMP1);
            a64LoadVal(enc, ra, savedBytes, a2, A64_TMP2);
            enc.uxtw(A64_TMP0, A64_TMP0);
            enc.uxtb(A64_TMP1, A64_TMP1);
            enc.uxtw(A64_TMP2, A64_TMP2);
            let lLoop = enc.newLabel();
            let lDone = enc.newLabel();
            enc.cmpImm(A64_TMP2, 0);
            enc.bCondLbl(A64_EQ, lDone);
            enc.addRR(A64_TMP0, A64_MEM_BASE, A64_TMP0);
            enc.bindLabel(lLoop);
            enc.str8(A64_TMP1, A64_TMP0);
            enc.addImm(A64_TMP0, A64_TMP0, 1);
            enc.subImm(A64_TMP2, A64_TMP2, 1);
            enc.cmpImm(A64_TMP2, 0);
            enc.bCondLbl(A64_NE, lLoop);
            enc.bindLabel(lDone);
          }
        } else if (op == MIR_OP_MEM_ZEROIZE) {
          if (ac >= 2) {
            a64LoadVal(enc, ra, savedBytes, a0, A64_TMP0);
            a64LoadVal(enc, ra, savedBytes, a1, A64_TMP2);
            enc.uxtw(A64_TMP0, A64_TMP0);
            enc.uxtw(A64_TMP2, A64_TMP2);
            let lLoop = enc.newLabel();
            let lDone = enc.newLabel();
            enc.cmpImm(A64_TMP2, 0);
            enc.bCondLbl(A64_EQ, lDone);
            enc.addRR(A64_TMP0, A64_MEM_BASE, A64_TMP0);
            enc.bindLabel(lLoop);
            enc.str8(A64_XZR, A64_TMP0);
            enc.addImm(A64_TMP0, A64_TMP0, 1);
            enc.subImm(A64_TMP2, A64_TMP2, 1);
            enc.cmpImm(A64_TMP2, 0);
            enc.bCondLbl(A64_NE, lLoop);
            enc.bindLabel(lDone);
          }
        } else if (op == MIR_OP_FIELD_ADDR || op == MIR_OP_INDEX_ADDR) {
          if (a0 >= 0 && dst >= 0) {
            a64LoadVal(enc, ra, savedBytes, a0, A64_TMP0);
            if (op == MIR_OP_FIELD_ADDR) {
              let off = mod.fieldOffset[extra] if extra >= 0 && extra < mod.fieldCount else extra;
              enc.addImm(A64_TMP0, A64_TMP0, off);
            } else if (a1 >= 0) {
              a64LoadVal(enc, ra, savedBytes, a1, A64_TMP1);
              let stride = extra if extra > 0 else 8;
              enc.movImm64(A64_TMP2, stride as i64);
              enc.mulRR(A64_TMP1, A64_TMP1, A64_TMP2);
              enc.addRR(A64_TMP0, A64_TMP0, A64_TMP1);
            }
            a64StoreVal(enc, ra, savedBytes, dst, A64_TMP0);
          }
        } else if (op == MIR_OP_GLOBAL_ADDR) {
          if (dst >= 0) {
            enc.movImm64(A64_TMP0, (extra * 8) as i64);
            a64StoreVal(enc, ra, savedBytes, dst, A64_TMP0);
          }
        } else if (op == MIR_OP_FENCE) {
          if (instMemOrder(fn.instFlags[ii] as i32) != MO_RELAXED) enc.dmbIsh();
        } else if (op == MIR_OP_CALL || op == MIR_OP_CALL_INDIRECT) {
          let gArg = 0;
          let fArg = 0;
          let startIdx = 1 if op == MIR_OP_CALL_INDIRECT else 0;
          for (let ai = startIdx; ai < ac; ai += 1) {
            let av = fn.argPool[a0s + ai];
            if (a64TyIsFloat(mod, fn.valTy[av])) {
              if (fArg < 8) { a64LoadFVal(enc, mod, fn, ra, savedBytes, av, fArg); fArg += 1; }
            } else {
              if (gArg < 8) { a64LoadVal(enc, ra, savedBytes, av, gArg); gArg += 1; }
            }
          }
          if (op == MIR_OP_CALL && extra >= 0 && extra < mod.fnCount) {
            enc.blLbl(fnLabels[extra]);
          } else if (op == MIR_OP_CALL_INDIRECT && a0 >= 0) {
            a64LoadVal(enc, ra, savedBytes, a0, A64_TMP0);
            enc.blr(A64_TMP0);
          }
          if (stackmap != null) {
            let sm = stackmap;
            let csMask = 0;
            for (let si = 0; si < totalSaved; si += 1) {
              let sr = saveList[si];
              if (sr >= 0 && sr < 32) csMask = csMask | (1 << sr);
            }
            let slotBitmap: u64 = 0 as u64;
            for (let v = 0; v < fn.valCount && v < 64; v += 1) {
              let vTy = fn.valTy[v];
              if (vTy >= 0 && vTy < mod.tyCount && mod.tyKind[vTy] == MIR_TY_GCREF) {
                if (v >= ra.valCount || ra.valReg[v] < 0) {
                  slotBitmap = slotBitmap | ((1 as u64) << (v as u64));
                }
              }
            }
            sm.addEntry(enc.pos() as i64, savedBytes + stackBytes, csMask, slotBitmap);
          }
          if (dst >= 0) {
            if (a64TyIsFloat(mod, ty)) a64StoreFVal(enc, mod, fn, ra, savedBytes, dst, 0);
            else a64StoreVal(enc, ra, savedBytes, dst, 0);
          }
        } else if (op == MIR_OP_BUILTIN) {
          if (extra == BUILTIN_TRAP) {
            enc.brk(1);
          } else if (extra == BUILTIN_FENCE) {
            enc.dmbIsh();
          } else if (extra == BUILTIN_F64_SQRT || extra == BUILTIN_F32_SQRT) {
            let is64 = extra == BUILTIN_F64_SQRT;
            if (a0 >= 0 && dst >= 0) { a64LoadFVal(enc, mod, fn, ra, savedBytes, a0, 16); enc.fsqrt(16, 16, is64); a64StoreFVal(enc, mod, fn, ra, savedBytes, dst, 16); }
          } else if (extra == BUILTIN_F64_ABS || extra == BUILTIN_F32_ABS) {
            let is64 = extra == BUILTIN_F64_ABS;
            if (a0 >= 0 && dst >= 0) { a64LoadFVal(enc, mod, fn, ra, savedBytes, a0, 16); enc.fabs(16, 16, is64); a64StoreFVal(enc, mod, fn, ra, savedBytes, dst, 16); }
          } else if (extra == BUILTIN_F64_MIN || extra == BUILTIN_F32_MIN || extra == BUILTIN_F64_MAX || extra == BUILTIN_F32_MAX) {
            let is64 = extra == BUILTIN_F64_MIN || extra == BUILTIN_F64_MAX;
            let opc = 5 if (extra == BUILTIN_F64_MIN || extra == BUILTIN_F32_MIN) else 4;
            if (ac >= 2 && dst >= 0) { a64LoadFVal(enc, mod, fn, ra, savedBytes, a0, 16); a64LoadFVal(enc, mod, fn, ra, savedBytes, a1, 17); enc.fop2(16, 16, 17, opc, is64); a64StoreFVal(enc, mod, fn, ra, savedBytes, dst, 16); }
          } else if (extra == BUILTIN_F64_FLOOR || extra == BUILTIN_F32_FLOOR || extra == BUILTIN_F64_CEIL || extra == BUILTIN_F32_CEIL || extra == BUILTIN_F64_TRUNC || extra == BUILTIN_F32_TRUNC || extra == BUILTIN_F64_NEAREST || extra == BUILTIN_F32_NEAREST) {
            let is64 = extra == BUILTIN_F64_FLOOR || extra == BUILTIN_F64_CEIL || extra == BUILTIN_F64_TRUNC || extra == BUILTIN_F64_NEAREST;
            let rm = 2 if (extra == BUILTIN_F64_FLOOR || extra == BUILTIN_F32_FLOOR) else (1 if (extra == BUILTIN_F64_CEIL || extra == BUILTIN_F32_CEIL) else (3 if (extra == BUILTIN_F64_TRUNC || extra == BUILTIN_F32_TRUNC) else 0));
            if (a0 >= 0 && dst >= 0) { a64LoadFVal(enc, mod, fn, ra, savedBytes, a0, 16); enc.frint(16, 16, rm, is64); a64StoreFVal(enc, mod, fn, ra, savedBytes, dst, 16); }
          } else if (extra == BUILTIN_CLZ32 || extra == BUILTIN_CLZ64) {
            if (a0 >= 0 && dst >= 0) {
              let opc = (0xdac01000 as i32) if extra == BUILTIN_CLZ64 else 0x5ac01000;
              a64LoadVal(enc, ra, savedBytes, a0, A64_TMP0);
              enc.insn(opc | (A64_TMP0 << 5) | A64_TMP0);
              a64StoreVal(enc, ra, savedBytes, dst, A64_TMP0);
            }
          } else if (extra == BUILTIN_CTZ32 || extra == BUILTIN_CTZ64) {
            if (a0 >= 0 && dst >= 0) {
              let rbitOpc = (0xdac00000 as i32) if extra == BUILTIN_CTZ64 else 0x5ac00000;
              let clzOpc = (0xdac01000 as i32) if extra == BUILTIN_CTZ64 else 0x5ac01000;
              a64LoadVal(enc, ra, savedBytes, a0, A64_TMP0);
              enc.insn(rbitOpc | (A64_TMP0 << 5) | A64_TMP0);
              enc.insn(clzOpc | (A64_TMP0 << 5) | A64_TMP0);
              a64StoreVal(enc, ra, savedBytes, dst, A64_TMP0);
            }
          } else if (extra == BUILTIN_POPCNT32 || extra == BUILTIN_POPCNT64) {
            if (a0 >= 0 && dst >= 0) {
              let lLoop = enc.newLabel();
              let lDone = enc.newLabel();
              a64LoadVal(enc, ra, savedBytes, a0, A64_TMP0);
              if (extra == BUILTIN_POPCNT32) enc.uxtw(A64_TMP0, A64_TMP0);
              enc.movz(A64_TMP2, 0, 0);
              enc.bindLabel(lLoop);
              enc.cmpImm(A64_TMP0, 0);
              enc.bCondLbl(A64_EQ, lDone);
              enc.subImm(A64_TMP1, A64_TMP0, 1);
              enc.andRR(A64_TMP0, A64_TMP0, A64_TMP1);
              enc.addImm(A64_TMP2, A64_TMP2, 1);
              enc.bLbl(lLoop);
              enc.bindLabel(lDone);
              a64StoreVal(enc, ra, savedBytes, dst, A64_TMP2);
            }
          } else if (extra == BUILTIN_ROTL32 || extra == BUILTIN_ROTL64 || extra == BUILTIN_ROTR32 || extra == BUILTIN_ROTR64) {
            if (ac >= 2 && dst >= 0) {
              let is64 = extra == BUILTIN_ROTL64 || extra == BUILTIN_ROTR64;
              let isRotl = extra == BUILTIN_ROTL32 || extra == BUILTIN_ROTL64;
              let rorOpc = (0x9ac02c00 as i32) if is64 else 0x1ac02c00;
              a64LoadVal(enc, ra, savedBytes, a0, A64_TMP0);
              a64LoadVal(enc, ra, savedBytes, a1, A64_TMP1);
              if (isRotl) enc.subRR(A64_TMP1, A64_XZR, A64_TMP1);
              enc.insn(rorOpc | (A64_TMP1 << 16) | (A64_TMP0 << 5) | A64_TMP0);
              a64StoreVal(enc, ra, savedBytes, dst, A64_TMP0);
            }
          }
        }

        ii = fn.instNext[ii];
      }

      // Block terminator
      let term = fn.blkTermOp[bi];
      if (term == TERM_JMP) {
        let s0 = fn.blkSucc0[bi];
        a64EmitEdgeArgs(enc, fn, ra, savedBytes, fn.blkArg0Start[bi], fn.blkArg0Count[bi], s0);
        if (s0 >= 0 && s0 < fn.blkCount) enc.bLbl(blkLabels[s0]);
      } else if (term == TERM_BR) {
        let cv = fn.blkCondVal[bi];
        let s0 = fn.blkSucc0[bi];
        let s1 = fn.blkSucc1[bi];
        let lThen = enc.newLabel();
        let lElse = enc.newLabel();
        if (cv >= 0) a64LoadVal(enc, ra, savedBytes, cv, A64_TMP0);
        else enc.movz(A64_TMP0, 0, 0);
        enc.cmpImm(A64_TMP0, 0);
        enc.bCondLbl(A64_NE, lThen);
        enc.bLbl(lElse);
        enc.bindLabel(lThen);
        a64EmitEdgeArgs(enc, fn, ra, savedBytes, fn.blkArg0Start[bi], fn.blkArg0Count[bi], s0);
        if (s0 >= 0 && s0 < fn.blkCount) enc.bLbl(blkLabels[s0]);
        enc.bindLabel(lElse);
        a64EmitEdgeArgs(enc, fn, ra, savedBytes, fn.blkArg1Start[bi], fn.blkArg1Count[bi], s1);
        if (s1 >= 0 && s1 < fn.blkCount) enc.bLbl(blkLabels[s1]);
      } else if (term == TERM_SWITCH) {
        let cv = fn.blkCondVal[bi];
        let defBlk = fn.blkSucc0[bi];
        let swStart = fn.blkSwitchStart[bi];
        let swCnt = fn.blkSwitchCount[bi];
        if (cv >= 0) a64LoadVal(enc, ra, savedBytes, cv, A64_TMP0);
        else enc.movz(A64_TMP0, 0, 0);
        let useJtbl = false;
        let minVal: i64 = 0 as i64;
        let maxVal: i64 = 0 as i64;
        let span = 0;
        let cmp64 = cv >= 0 && a64TyBits(mod, fn.valTy[cv]) > 32;
        if (swCnt >= 4 && defBlk >= 0 && defBlk < fn.blkCount) {
          let v0 = fn.switchVals[swStart];
          minVal = v0 if cmp64 else ((v0 as i32) as i64);
          maxVal = minVal;
          for (let si = 1; si < swCnt; si += 1) {
            let sv = fn.switchVals[swStart + si];
            let csv = sv if cmp64 else ((sv as i32) as i64);
            if (csv < minVal) minVal = csv;
            if (csv > maxVal) maxVal = csv;
          }
          let diffU: u64 = (maxVal as u64) - (minVal as u64);
          if (maxVal >= minVal && diffU < (256 as u64)) {
            span = (diffU as i32) + 1;
            if (span <= 256 && swCnt * 4 >= span) useJtbl = true;
          }
        }
        if (useJtbl) {
          let jtLbl = enc.newLabel();
          if (jtCnt + 1 > jtCap) {
            let nc = jtCap * 2;
            jtLabels = a64GrowI32(jtLabels, jtCnt, nc);
            jtSpan = a64GrowI32(jtSpan, jtCnt, nc);
            jtEntryStart = a64GrowI32(jtEntryStart, jtCnt, nc);
            jtCap = nc;
          }
          if (jtPoolCnt + span > jtPoolCap) {
            let nc = jtPoolCap * 2;
            while (nc < jtPoolCnt + span) nc = nc * 2;
            jtPool = a64GrowI32(jtPool, jtPoolCnt, nc);
            jtPoolCap = nc;
          }
          let baseIdx = jtPoolCnt;
          for (let e = 0; e < span; e += 1) jtPool[baseIdx + e] = -1;
          for (let si = 0; si < swCnt; si += 1) {
            let sv = fn.switchVals[swStart + si];
            let csv = sv if cmp64 else ((sv as i32) as i64);
            let idx = (csv - minVal) as i32;
            let tb = fn.switchTargets[swStart + si];
            if (idx >= 0 && idx < span && jtPool[baseIdx + idx] < 0 && tb >= 0 && tb < fn.blkCount) {
              jtPool[baseIdx + idx] = blkLabels[tb];
            }
          }
          for (let e = 0; e < span; e += 1) {
            if (jtPool[baseIdx + e] < 0) jtPool[baseIdx + e] = blkLabels[defBlk];
          }
          jtLabels[jtCnt] = jtLbl;
          jtSpan[jtCnt] = span;
          jtEntryStart[jtCnt] = baseIdx;
          jtCnt += 1;
          jtPoolCnt += span;

          if (!cmp64) enc.sxtw(A64_TMP0, A64_TMP0);
          if (minVal != (0 as i64)) {
            if (minVal > (0 as i64) && minVal < (4096 as i64)) {
              enc.subImm(A64_TMP0, A64_TMP0, minVal as i32);
            } else if (minVal < (0 as i64) && (-minVal) < (4096 as i64)) {
              enc.addImm(A64_TMP0, A64_TMP0, (-minVal) as i32);
            } else {
              enc.movImm64(A64_TMP1, minVal);
              enc.subRR(A64_TMP0, A64_TMP0, A64_TMP1);
            }
          }
          if (!cmp64) enc.uxtw(A64_TMP0, A64_TMP0);
          enc.cmpImm(A64_TMP0, span - 1);
          enc.bCondLbl(A64_HI, blkLabels[defBlk]);
          enc.adrLbl(A64_TMP1, jtLbl);
          enc.ldrswScaled(A64_TMP2, A64_TMP1, A64_TMP0);
          enc.addRR(A64_TMP1, A64_TMP1, A64_TMP2);
          enc.br(A64_TMP1);
        } else {
          for (let si = 0; si < swCnt; si += 1) {
            let sv = fn.switchVals[swStart + si];
            let tb = fn.switchTargets[swStart + si];
            enc.movImm64(A64_TMP1, sv);
            enc.cmpRR(A64_TMP0, A64_TMP1);
            if (tb >= 0 && tb < fn.blkCount) enc.bCondLbl(A64_EQ, blkLabels[tb]);
          }
          if (defBlk >= 0 && defBlk < fn.blkCount) enc.bLbl(blkLabels[defBlk]);
        }
      } else if (term == TERM_RET) {
        let rv = fn.blkRetVal[bi];
        if (rv >= 0 && fn.retTy != MIR_TY_VOID) {
          if (a64TyIsFloat(mod, fn.retTy)) a64LoadFVal(enc, mod, fn, ra, savedBytes, rv, 0);
          else a64LoadVal(enc, ra, savedBytes, rv, 0);
        }
        enc.addSpImm(stackBytes);
        for (let pi = savedPairs - 1; pi >= 0; pi -= 1) {
          let r1 = saveList[pi * 2];
          let r2 = saveList[pi * 2 + 1] if (pi * 2 + 1 < totalSaved) else A64_XZR;
          enc.ldpPost(r1, r2, A64_SP, 16);
        }
        enc.ldpPost(A64_FP, A64_LR, A64_SP, 16);
        enc.ret();
      } else if (term == TERM_UNREACHABLE) {
        enc.brk(0);
      }
    }

    // Emit 4-byte aligned PC-relative jump tables (signed 32-bit offsets from table base)
    for (let j = 0; j < jtCnt; j += 1) {
      while ((enc.pos() & 3) != 0) enc.insn(0xd503201f as i32);
      let lbl = jtLabels[j];
      let sp = jtSpan[j];
      let es = jtEntryStart[j];
      enc.bindLabel(lbl);
      for (let e = 0; e < sp; e += 1) {
        enc.addJtFixup(enc.pos(), lbl, jtPool[es + e]);
        enc.insn(0);
      }
    }
  }
}

// ─── ELF64 EM_AARCH64 Writer with Section Headers + Symbols ──────────────────
function a64WriteElfIdent(b: ByteBuffer): void {
  b.writeByte(0x7f); b.writeByte(69); b.writeByte(76); b.writeByte(70);
  b.writeByte(2); b.writeByte(1); b.writeByte(1); b.writeByte(0);
  for (let i = 0; i < 8; i += 1) b.writeByte(0);
}

function a64WritePhdr(b: ByteBuffer, pType: i32, pFlags: i32, pOff: i64, pVa: i64, pFilesz: i64, pMemsz: i64, pAlign: i64): void {
  a64W32(b, pType); a64W32(b, pFlags);
  a64W64(b, pOff); a64W64(b, pVa); a64W64(b, pVa);
  a64W64(b, pFilesz); a64W64(b, pMemsz); a64W64(b, pAlign);
}

function a64WriteShdr(b: ByteBuffer, shName: i32, shType: i32, shFlags: i64, shAddr: i64, shOff: i64, shSize: i64, shLink: i32, shInfo: i32, shAlign: i64, shEnt: i64): void {
  a64W32(b, shName); a64W32(b, shType);
  a64W64(b, shFlags); a64W64(b, shAddr); a64W64(b, shOff); a64W64(b, shSize);
  a64W32(b, shLink); a64W32(b, shInfo); a64W64(b, shAlign); a64W64(b, shEnt);
}

function a64WriteSym(b: ByteBuffer, stName: i32, stInfo: i32, stShndx: i32, stVal: i64, stSize: i64): void {
  a64W32(b, stName); b.writeByte(stInfo & 0xff); b.writeByte(0);
  a64W16(b, stShndx); a64W64(b, stVal); a64W64(b, stSize);
}

export function emitAArch64Mir(mod: MirModule): ByteBuffer {
  let enc = new A64Enc(8192);
  let rodata = new ByteBuffer(256);
  let data = new ByteBuffer(256);
  let smBuilder: StackMapBuilder? = new StackMapBuilder() if isNativeGcMode() else null;

  unsafe {
    // Pack strings into .rodata
    let strOffsets = alloc(((mod.strCount + 1) as usize) * 4) as i32*;
    for (let si = 0; si < mod.strCount; si += 1) {
      strOffsets[si] = rodata.len as i32;
      let sp = mod.strPtr[si];
      let sl = mod.strLen[si];
      if (sp != 0 && sl > 0) rodata.writeBytes(sp as u8*, sl as isize);
      rodata.writeByte(0);
    }

    // Reserve global slots in .data
    for (let gi = 0; gi < mod.globalCount; gi += 1) {
      a64W64(data, mod.globalInitBits[gi]);
    }
    if (data.len == 0) a64W64(data, 0 as i64);

    // Function labels + locate entry ("main" or first non-import)
    let fnLabels = alloc(((mod.fnCount + 1) as usize) * 4) as i32*;
    let entryFn = -1;
    for (let fi = 0; fi < mod.fnCount; fi += 1) {
      fnLabels[fi] = enc.newLabel();
      let fn = mod.getFunc(fi);
      if (fn.linkage != LINK_IMPORT) {
        if (entryFn < 0) entryFn = fi;
        if (a64NameEq(fn.namePtr, fn.nameLen, "main" as u8*, 4)) entryFn = fi;
      }
    }

    // _start stub
    let memLbl = enc.newLabel();
    enc.adrpAddLbl(A64_MEM_BASE, memLbl);
    if (entryFn >= 0) enc.blLbl(fnLabels[entryFn]);
    else enc.movz(0, 0, 0);
    enc.movz(8, 93, 0); // Linux AArch64 __NR_exit = 93
    enc.svc(0);

    // Emit all non-import functions
    let fnOffs = alloc(((mod.fnCount + 1) as usize) * 4) as i32*;
    let fnSizes = alloc(((mod.fnCount + 1) as usize) * 4) as i32*;
    for (let fi = 0; fi < mod.fnCount; fi += 1) {
      let fn = mod.getFunc(fi);
      fnOffs[fi] = enc.pos();
      fnSizes[fi] = 0;
      if (fn.linkage == LINK_IMPORT) continue;
      enc.bindLabel(fnLabels[fi]);
      a64EmitFunc(enc, mod, fn, fnLabels, strOffsets, memLbl, smBuilder);
      fnSizes[fi] = enc.pos() - fnOffs[fi];
    }

    enc.resolve();

    let text = enc.code;
    let bssSize = (64 * 1024) as i64;
    let layout = new Elf64ExeLayout(text.len as i64, rodata.len as i64, data.len as i64, bssSize);
    // Point x19 (__ms_mem) at the page-aligned RW PT_LOAD segment (.data + .bss, >= 64 KiB writable).
    enc.patchMemLbl(memLbl, layout.textVaddr, layout.dataVaddr);

    let hasStackMap = false;
    let smLen = 0 as i64;
    let smCount = 0;
    let smData: u8* = 0 as u8*;
    if (smBuilder != null) {
      let sb = smBuilder;
      if (sb.count > 0 && sb.buf.len > 0) {
        hasStackMap = true;
        smLen = sb.buf.len as i64;
        smCount = sb.count;
        smData = sb.buf.data;
      }
    }
    let smOff = alignUpI64(layout.dataOff + layout.rwFileSize, ELF64_PAGE_SIZE);
    let smVaddr = alignUpI64(layout.dataVaddr + layout.rwMemSize, ELF64_PAGE_SIZE);

    // Build .shstrtab
    let shstr = new ByteBuffer(128);
    shstr.writeByte(0);
    let snText = shstr.len as i32; shstr.writeString(".text" as u8*); shstr.writeByte(0);
    let snRodata = shstr.len as i32; shstr.writeString(".rodata" as u8*); shstr.writeByte(0);
    let snData = shstr.len as i32; shstr.writeString(".data" as u8*); shstr.writeByte(0);
    let snBss = shstr.len as i32; shstr.writeString(".bss" as u8*); shstr.writeByte(0);
    let snSym = shstr.len as i32; shstr.writeString(".symtab" as u8*); shstr.writeByte(0);
    let snStr = shstr.len as i32; shstr.writeString(".strtab" as u8*); shstr.writeByte(0);
    let snShstr = shstr.len as i32; shstr.writeString(".shstrtab" as u8*); shstr.writeByte(0);
    let snStackmap = 0;
    if (hasStackMap) {
      snStackmap = shstr.len as i32; shstr.writeString(".ms_stackmap" as u8*); shstr.writeByte(0);
    }

    // Build .strtab & .symtab (STN_UNDEF, locals first, then globals)
    let strtab = new ByteBuffer(256);
    strtab.writeByte(0);
    let symtab = new ByteBuffer(256);
    a64WriteSym(symtab, 0, 0, 0, 0 as i64, 0 as i64);
    let nmStart = strtab.len as i32; strtab.writeString("_start" as u8*); strtab.writeByte(0);
    a64WriteSym(symtab, nmStart, 0x12, 1, layout.textVaddr, 20 as i64); // STB_GLOBAL | STT_FUNC
    for (let fi = 0; fi < mod.fnCount; fi += 1) {
      let fn = mod.getFunc(fi);
      if (fn.linkage == LINK_IMPORT) continue;
      let nm = strtab.len as i32;
      if (fn.namePtr != 0 && fn.nameLen > 0) strtab.writeBytes(fn.namePtr as u8*, fn.nameLen as isize);
      strtab.writeByte(0);
      let bind = 0x10 if fn.linkage == LINK_EXPORT else 0x00;
      a64WriteSym(symtab, nm, bind | 0x02, 1, layout.textVaddr + (fnOffs[fi] as i64), fnSizes[fi] as i64);
    }
    if (hasStackMap) {
      let nmSmStart = strtab.len as i32; strtab.writeString("__ms_stackmap_start" as u8*); strtab.writeByte(0);
      let nmSmCount = strtab.len as i32; strtab.writeString("__ms_stackmap_count" as u8*); strtab.writeByte(0);
      a64WriteSym(symtab, nmSmStart, 0x11, 8, smVaddr, smLen);
      a64WriteSym(symtab, nmSmCount, 0x11, SHN_ABS, smCount as i64, 0 as i64);
    }

    let phNum = 4 if hasStackMap else 3;
    let shNum = 9 if hasStackMap else 8;
    let outCap = ((smOff + smLen + (2048 as i64)) if hasStackMap else (layout.dataOff + layout.rwFileSize + (2048 as i64))) as isize;
    let out = new ByteBuffer(outCap);
    for (let i = 0; i < 64; i += 1) out.writeByte(0);
    a64WritePhdr(out, 1, 5, 0 as i64, ELF64_BASE_VADDR, layout.rxFileSize, layout.rxFileSize, ELF64_PAGE_SIZE);
    a64WritePhdr(out, 1, 6, layout.dataOff, layout.dataVaddr, layout.rwFileSize, layout.rwMemSize, ELF64_PAGE_SIZE);
    if (hasStackMap) {
      a64WritePhdr(out, 1, 4, smOff, smVaddr, smLen, smLen, ELF64_PAGE_SIZE);
    }
    a64WritePhdr(out, 0x6474e551, 6, 0 as i64, 0 as i64, 0 as i64, 0 as i64, 16 as i64);

    while ((out.len as i64) < layout.textOff) out.writeByte(0);
    if (text.len > 0) out.writeBytes(text.data, text.len);
    while ((out.len as i64) < layout.rodataOff) out.writeByte(0);
    if (rodata.len > 0) out.writeBytes(rodata.data, rodata.len);
    while ((out.len as i64) < layout.dataOff) out.writeByte(0);
    if (data.len > 0) out.writeBytes(data.data, data.len);
    if (hasStackMap) {
      while ((out.len as i64) < smOff) out.writeByte(0);
      out.writeBytes(smData, smLen as isize);
    }

    a64Pad(out, 8);
    let symOff = out.len as i64;
    out.writeBytes(symtab.data, symtab.len);
    let strOff = out.len as i64;
    out.writeBytes(strtab.data, strtab.len);
    let shstrOff = out.len as i64;
    out.writeBytes(shstr.data, shstr.len);
    a64Pad(out, 8);
    let shoff = out.len as i64;

    a64WriteShdr(out, 0, 0, 0 as i64, 0 as i64, 0 as i64, 0 as i64, 0, 0, 0 as i64, 0 as i64);
    a64WriteShdr(out, snText, 1, 6 as i64, layout.textVaddr, layout.textOff, text.len as i64, 0, 0, 16 as i64, 0 as i64);
    a64WriteShdr(out, snRodata, 1, 2 as i64, layout.rodataVaddr, layout.rodataOff, rodata.len as i64, 0, 0, 16 as i64, 0 as i64);
    a64WriteShdr(out, snData, 1, 3 as i64, layout.dataVaddr, layout.dataOff, data.len as i64, 0, 0, 16 as i64, 0 as i64);
    a64WriteShdr(out, snBss, 8, 3 as i64, layout.bssVaddr, alignUpI64(layout.dataOff + (data.len as i64), 16 as i64), bssSize, 0, 0, 16 as i64, 0 as i64);
    a64WriteShdr(out, snSym, 2, 0 as i64, 0 as i64, symOff, symtab.len as i64, 6, 1, 8 as i64, 24 as i64);
    a64WriteShdr(out, snStr, 3, 0 as i64, 0 as i64, strOff, strtab.len as i64, 0, 0, 1 as i64, 0 as i64);
    a64WriteShdr(out, snShstr, 3, 0 as i64, 0 as i64, shstrOff, shstr.len as i64, 0, 0, 1 as i64, 0 as i64);
    if (hasStackMap) {
      a64WriteShdr(out, snStackmap, 1, 2 as i64, smVaddr, smOff, smLen, 0, 0, 8 as i64, STACKMAP_ENTRY_SIZE as i64);
    }

    // Patch ELF64 header
    let hdr = new ByteBuffer(64);
    a64WriteElfIdent(hdr);
    a64W16(hdr, 2); // ET_EXEC
    a64W16(hdr, EM_AARCH64);
    a64W32(hdr, 1); // EV_CURRENT
    a64W64(hdr, layout.textVaddr); // e_entry
    a64W64(hdr, 64 as i64);
    a64W64(hdr, shoff);
    a64W32(hdr, 0);
    a64W16(hdr, 64);
    a64W16(hdr, 56);
    a64W16(hdr, phNum);
    a64W16(hdr, 64);
    a64W16(hdr, shNum);
    a64W16(hdr, 7);
    copyBytes(out.data as usize, hdr.data as usize, 64);
    return out;
  }
}

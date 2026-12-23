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
import {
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
import { alignUpI64, ELF64_BASE_VADDR, ELF64_PAGE_SIZE, Elf64ExeLayout } from "./elf64";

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
  fixKind: i32*; // 0=B(26), 1=B.cond(19), 2=BL(26), 3=ADR(21)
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

  resolve(): void {
    for (let i = 0; i < this.fixCount; i += 1) {
      unsafe {
        let lbl = this.fixLbl[i];
        let tgt = this.lblOff[lbl];
        if (tgt >= 0) this.patchBranch(this.fixOff[i], tgt, this.fixKind[i]);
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
  blr(reg: i32): void { this.insn((0xd63f0000 as i32) | ((reg & 31) << 5)); }
  ret(): void { this.insn(0xd65f03c0 as i32); }
  dmbIsh(): void { this.insn(0xd5033bbf as i32); }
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

// ─── Per-Function Lowering (AAPCS64 slot-backed with x19=__ms_mem) ────────────
function a64SlotOff(valId: i32): i32 {
  return (valId + 1) * 8;
}

function a64LoadVal(enc: A64Enc, valId: i32, reg: i32): void {
  enc.ldr64(reg, A64_FP, -a64SlotOff(valId));
}

function a64StoreVal(enc: A64Enc, valId: i32, reg: i32): void {
  enc.str64(reg, A64_FP, -a64SlotOff(valId));
}

function a64LoadFVal(enc: A64Enc, mod: MirModule, fn: MirFunc, valId: i32, vreg: i32): void {
  a64LoadVal(enc, valId, A64_TMP0);
  unsafe { enc.fmovFromGpr(vreg, A64_TMP0, a64TyIsF64(mod, fn.valTy[valId])); }
}

function a64StoreFVal(enc: A64Enc, mod: MirModule, fn: MirFunc, valId: i32, vreg: i32): void {
  unsafe { enc.fmovToGpr(A64_TMP0, vreg, a64TyIsF64(mod, fn.valTy[valId])); }
  a64StoreVal(enc, valId, A64_TMP0);
}

function a64EmitEdgeArgs(enc: A64Enc, fn: MirFunc, argStart: i32, argCnt: i32, targetBlk: i32): void {
  if (argCnt <= 0 || targetBlk < 0 || targetBlk >= fn.blkCount) return;
  unsafe {
    let pStart = fn.blkParamStart[targetBlk];
    let pCnt = fn.blkParamCount[targetBlk];
    let n = argCnt if argCnt < pCnt else pCnt;
    // Stage through frame tail to avoid clobbering cycles
    let stageBase = (fn.valCount + 16) * 8;
    for (let i = 0; i < n; i += 1) {
      let srcV = fn.argPool[argStart + i];
      a64LoadVal(enc, srcV, A64_TMP0);
      enc.str64(A64_TMP0, A64_FP, -(stageBase + i * 8));
    }
    for (let i = 0; i < n; i += 1) {
      let dstV = fn.argPool[pStart + i];
      enc.ldr64(A64_TMP0, A64_FP, -(stageBase + i * 8));
      a64StoreVal(enc, dstV, A64_TMP0);
    }
  }
}

function a64EmitFunc(
  enc: A64Enc,
  mod: MirModule,
  fn: MirFunc,
  fnLabels: i32*,
  strOffsets: i32*,
  memLbl: i32
): void {
  unsafe {
    let nSlots = fn.valCount + 32;
    let stackBytes = ((nSlots * 8 + 15) / 16) * 16;
    if (stackBytes > 32768) stackBytes = 32768;

    // Prologue: save FP/LR, x19, establish FP, allocate frame
    enc.stpPre(A64_FP, A64_LR, A64_SP, -16);
    enc.movRR(A64_FP, A64_SP);
    enc.stpPre(A64_MEM_BASE, A64_XZR, A64_SP, -16);
    enc.subImm(A64_SP, A64_SP, stackBytes);
    enc.adrLbl(A64_MEM_BASE, memLbl);

    // Spill incoming AAPCS64 parameters
    let gprIdx = 0;
    let fprIdx = 0;
    for (let p = 0; p < fn.paramCount; p += 1) {
      let pv = fn.paramValStart + p;
      let pty = fn.valTy[pv];
      if (a64TyIsFloat(mod, pty)) {
        if (fprIdx < 8) {
          enc.fmovToGpr(A64_TMP0, fprIdx, a64TyIsF64(mod, pty));
          a64StoreVal(enc, pv, A64_TMP0);
          fprIdx += 1;
        }
      } else {
        if (gprIdx < 8) {
          a64StoreVal(enc, pv, gprIdx);
          gprIdx += 1;
        }
      }
    }

    let blkLabels = alloc(((fn.blkCount + 1) as usize) * 4) as i32*;
    for (let bi = 0; bi < fn.blkCount; bi += 1) blkLabels[bi] = enc.newLabel();
    let localStackOff = 0;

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
          if (op == MIR_OP_FN_ADDR) v = extra as i64;
          enc.movImm64(A64_TMP0, v);
          if (dst >= 0) a64StoreVal(enc, dst, A64_TMP0);
        } else if (op == MIR_OP_STR_ADDR) {
          let so = strOffsets[extra] if extra >= 0 && extra < mod.strCount else 0;
          enc.movImm64(A64_TMP0, so as i64);
          if (dst >= 0) a64StoreVal(enc, dst, A64_TMP0);
        } else if (op == MIR_OP_COPY) {
          if (a0 >= 0 && dst >= 0) {
            a64LoadVal(enc, a0, A64_TMP0);
            a64StoreVal(enc, dst, A64_TMP0);
          }
        } else if (op == MIR_OP_SELECT || op == MIR_OP_SELECT_CT) {
          if (ac >= 3 && dst >= 0) {
            a64LoadVal(enc, a0, A64_TMP0);
            a64LoadVal(enc, a1, A64_TMP1);
            a64LoadVal(enc, a2, A64_TMP2);
            enc.cmpImm(A64_TMP0, 0);
            enc.csel(A64_TMP0, A64_TMP1, A64_TMP2, A64_NE);
            a64StoreVal(enc, dst, A64_TMP0);
          }
        } else if (op >= MIR_OP_ADD && op <= MIR_OP_LSHR) {
          if (ac >= 2 && dst >= 0) {
            a64LoadVal(enc, a0, A64_TMP0);
            a64LoadVal(enc, a1, A64_TMP1);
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
            a64StoreVal(enc, dst, A64_TMP0);
          }
        } else if (op == MIR_OP_NEG || op == MIR_OP_BITNOT || op == MIR_OP_LNOT) {
          if (a0 >= 0 && dst >= 0) {
            a64LoadVal(enc, a0, A64_TMP0);
            if (op == MIR_OP_NEG) enc.subRR(A64_TMP0, A64_XZR, A64_TMP0);
            else if (op == MIR_OP_BITNOT) enc.mvnRR(A64_TMP0, A64_TMP0);
            else { enc.cmpImm(A64_TMP0, 0); enc.cset(A64_TMP0, A64_EQ); }
            a64StoreVal(enc, dst, A64_TMP0);
          }
        } else if (op >= MIR_OP_FADD && op <= MIR_OP_FDIV) {
          if (ac >= 2 && dst >= 0) {
            let is64 = a64TyIsF64(mod, ty);
            a64LoadFVal(enc, mod, fn, a0, 16);
            a64LoadFVal(enc, mod, fn, a1, 17);
            let opc = 2 if op == MIR_OP_FADD else (3 if op == MIR_OP_FSUB else (0 if op == MIR_OP_FMUL else 1));
            enc.fop2(16, 16, 17, opc, is64);
            a64StoreFVal(enc, mod, fn, dst, 16);
          }
        } else if (op == MIR_OP_FMA) {
          if (ac >= 3 && dst >= 0) {
            let is64 = a64TyIsF64(mod, ty);
            a64LoadFVal(enc, mod, fn, a0, 16);
            a64LoadFVal(enc, mod, fn, a1, 17);
            a64LoadFVal(enc, mod, fn, a2, 18);
            enc.fmadd(16, 16, 17, 18, is64);
            a64StoreFVal(enc, mod, fn, dst, 16);
          }
        } else if (op == MIR_OP_FNEG) {
          if (a0 >= 0 && dst >= 0) {
            let is64 = a64TyIsF64(mod, ty);
            a64LoadFVal(enc, mod, fn, a0, 16);
            enc.fneg(16, 16, is64);
            a64StoreFVal(enc, mod, fn, dst, 16);
          }
        } else if (op == MIR_OP_ICMP) {
          if (ac >= 2 && dst >= 0) {
            a64LoadVal(enc, a0, A64_TMP0);
            a64LoadVal(enc, a1, A64_TMP1);
            enc.cmpRR(A64_TMP0, A64_TMP1);
            enc.cset(A64_TMP0, a64CcFromMir(extra));
            a64StoreVal(enc, dst, A64_TMP0);
          }
        } else if (op == MIR_OP_FCMP) {
          if (ac >= 2 && dst >= 0) {
            let is64 = a64TyIsF64(mod, fn.valTy[a0]);
            a64LoadFVal(enc, mod, fn, a0, 16);
            a64LoadFVal(enc, mod, fn, a1, 17);
            enc.fcmp(16, 17, is64);
            enc.cset(A64_TMP0, a64CcFromMir(extra));
            a64StoreVal(enc, dst, A64_TMP0);
          }
        } else if (op == MIR_OP_CAST) {
          if (a0 >= 0 && dst >= 0) {
            let dstF64 = a64TyIsF64(mod, ty);
            let srcF64 = a64TyIsF64(mod, fn.valTy[a0]);
            if (extra == CAST_SITOFP) {
              a64LoadVal(enc, a0, A64_TMP0);
              enc.scvtf(16, A64_TMP0, dstF64);
              a64StoreFVal(enc, mod, fn, dst, 16);
            } else if (extra == CAST_UITOFP) {
              a64LoadVal(enc, a0, A64_TMP0);
              enc.ucvtf(16, A64_TMP0, dstF64);
              a64StoreFVal(enc, mod, fn, dst, 16);
            } else if (extra == CAST_FPTOSI) {
              a64LoadFVal(enc, mod, fn, a0, 16);
              enc.fcvtzs(A64_TMP0, 16, srcF64);
              a64StoreVal(enc, dst, A64_TMP0);
            } else if (extra == CAST_FPTOUI) {
              a64LoadFVal(enc, mod, fn, a0, 16);
              enc.fcvtzu(A64_TMP0, 16, srcF64);
              a64StoreVal(enc, dst, A64_TMP0);
            } else if (extra == CAST_FPEXT) {
              a64LoadFVal(enc, mod, fn, a0, 16);
              enc.fcvt(16, 16, true);
              a64StoreFVal(enc, mod, fn, dst, 16);
            } else if (extra == CAST_FPTRUNC) {
              a64LoadFVal(enc, mod, fn, a0, 16);
              enc.fcvt(16, 16, false);
              a64StoreFVal(enc, mod, fn, dst, 16);
            } else if (extra == CAST_SEXT) {
              a64LoadVal(enc, a0, A64_TMP0);
              let sb = a64TyBits(mod, fn.valTy[a0]);
              if (sb <= 8) enc.sxtb(A64_TMP0, A64_TMP0);
              else if (sb <= 16) enc.sxth(A64_TMP0, A64_TMP0);
              else if (sb <= 32) enc.sxtw(A64_TMP0, A64_TMP0);
              a64StoreVal(enc, dst, A64_TMP0);
            } else if (extra == CAST_ZEXT || extra == CAST_TRUNC) {
              a64LoadVal(enc, a0, A64_TMP0);
              let db = a64TyBits(mod, ty if extra == CAST_TRUNC else fn.valTy[a0]);
              if (db <= 8) enc.uxtb(A64_TMP0, A64_TMP0);
              else if (db <= 16) enc.uxth(A64_TMP0, A64_TMP0);
              else if (db <= 32) enc.uxtw(A64_TMP0, A64_TMP0);
              a64StoreVal(enc, dst, A64_TMP0);
            } else {
              // BITCAST / PTRTOINT / INTTOPTR
              a64LoadVal(enc, a0, A64_TMP0);
              a64StoreVal(enc, dst, A64_TMP0);
            }
          }
        } else if (op == MIR_OP_STACK_SLOT) {
          let sz = ((extra if extra > 0 else 8) + 7) & (-8);
          localStackOff += sz;
          if (dst >= 0) {
            enc.movImm64(A64_TMP0, localStackOff as i64);
            a64StoreVal(enc, dst, A64_TMP0);
          }
        } else if (op == MIR_OP_STACK_LOAD || op == MIR_OP_LOAD || op == MIR_OP_ATOMIC_LOAD || op == MIR_OP_GLOBAL_LOAD) {
          if (dst >= 0) {
            if (op == MIR_OP_GLOBAL_LOAD) {
              enc.movImm64(A64_TMP1, (extra * 8) as i64);
            } else if (a0 >= 0) {
              a64LoadVal(enc, a0, A64_TMP1);
            } else {
              enc.movz(A64_TMP1, 0, 0);
            }
            enc.addRR(A64_TMP1, A64_MEM_BASE, A64_TMP1);
            let bits = a64TyBits(mod, ty);
            if (bits <= 8) enc.ldr8(A64_TMP0, A64_TMP1);
            else if (bits <= 16) enc.ldr16(A64_TMP0, A64_TMP1);
            else if (bits <= 32) enc.ldr32(A64_TMP0, A64_TMP1, 0);
            else enc.ldr64(A64_TMP0, A64_TMP1, 0);
            a64StoreVal(enc, dst, A64_TMP0);
          }
        } else if (op == MIR_OP_STACK_STORE || op == MIR_OP_STORE || op == MIR_OP_ATOMIC_STORE || op == MIR_OP_GLOBAL_STORE) {
          if (op == MIR_OP_GLOBAL_STORE && a0 >= 0) {
            enc.movImm64(A64_TMP1, (extra * 8) as i64);
            enc.addRR(A64_TMP1, A64_MEM_BASE, A64_TMP1);
            a64LoadVal(enc, a0, A64_TMP0);
            enc.str64(A64_TMP0, A64_TMP1, 0);
          } else if (ac >= 2) {
            a64LoadVal(enc, a0, A64_TMP1);
            enc.addRR(A64_TMP1, A64_MEM_BASE, A64_TMP1);
            a64LoadVal(enc, a1, A64_TMP0);
            let bits = a64TyBits(mod, fn.valTy[a1]);
            if (bits <= 8) enc.str8(A64_TMP0, A64_TMP1);
            else if (bits <= 16) enc.str16(A64_TMP0, A64_TMP1);
            else if (bits <= 32) enc.str32(A64_TMP0, A64_TMP1, 0);
            else enc.str64(A64_TMP0, A64_TMP1, 0);
          }
        } else if (op == MIR_OP_FIELD_ADDR || op == MIR_OP_INDEX_ADDR) {
          if (a0 >= 0 && dst >= 0) {
            a64LoadVal(enc, a0, A64_TMP0);
            if (op == MIR_OP_FIELD_ADDR) {
              let off = mod.fieldOffset[extra] if extra >= 0 && extra < mod.fieldCount else extra;
              enc.addImm(A64_TMP0, A64_TMP0, off);
            } else if (a1 >= 0) {
              a64LoadVal(enc, a1, A64_TMP1);
              let stride = extra if extra > 0 else 8;
              enc.movImm64(A64_TMP2, stride as i64);
              enc.mulRR(A64_TMP1, A64_TMP1, A64_TMP2);
              enc.addRR(A64_TMP0, A64_TMP0, A64_TMP1);
            }
            a64StoreVal(enc, dst, A64_TMP0);
          }
        } else if (op == MIR_OP_GLOBAL_ADDR) {
          if (dst >= 0) {
            enc.movImm64(A64_TMP0, (extra * 8) as i64);
            a64StoreVal(enc, dst, A64_TMP0);
          }
        } else if (op == MIR_OP_FENCE) {
          enc.dmbIsh();
        } else if (op == MIR_OP_CALL || op == MIR_OP_CALL_INDIRECT) {
          let gArg = 0;
          let fArg = 0;
          let startIdx = 1 if op == MIR_OP_CALL_INDIRECT else 0;
          for (let ai = startIdx; ai < ac; ai += 1) {
            let av = fn.argPool[a0s + ai];
            if (a64TyIsFloat(mod, fn.valTy[av])) {
              if (fArg < 8) { a64LoadFVal(enc, mod, fn, av, fArg); fArg += 1; }
            } else {
              if (gArg < 8) { a64LoadVal(enc, av, gArg); gArg += 1; }
            }
          }
          if (op == MIR_OP_CALL && extra >= 0 && extra < mod.fnCount) {
            enc.blLbl(fnLabels[extra]);
          } else if (op == MIR_OP_CALL_INDIRECT && a0 >= 0) {
            a64LoadVal(enc, a0, A64_TMP0);
            enc.blr(A64_TMP0);
          }
          if (dst >= 0) {
            if (a64TyIsFloat(mod, ty)) a64StoreFVal(enc, mod, fn, dst, 0);
            else a64StoreVal(enc, dst, 0);
          }
        } else if (op == MIR_OP_BUILTIN) {
          if (extra == BUILTIN_TRAP) {
            enc.brk(1);
          } else if (extra == BUILTIN_F64_SQRT || extra == BUILTIN_F32_SQRT) {
            let is64 = extra == BUILTIN_F64_SQRT;
            if (a0 >= 0 && dst >= 0) { a64LoadFVal(enc, mod, fn, a0, 16); enc.fsqrt(16, 16, is64); a64StoreFVal(enc, mod, fn, dst, 16); }
          } else if (extra == BUILTIN_F64_ABS || extra == BUILTIN_F32_ABS) {
            let is64 = extra == BUILTIN_F64_ABS;
            if (a0 >= 0 && dst >= 0) { a64LoadFVal(enc, mod, fn, a0, 16); enc.fabs(16, 16, is64); a64StoreFVal(enc, mod, fn, dst, 16); }
          } else if (extra == BUILTIN_F64_MIN || extra == BUILTIN_F32_MIN || extra == BUILTIN_F64_MAX || extra == BUILTIN_F32_MAX) {
            let is64 = extra == BUILTIN_F64_MIN || extra == BUILTIN_F64_MAX;
            let opc = 5 if (extra == BUILTIN_F64_MIN || extra == BUILTIN_F32_MIN) else 4;
            if (ac >= 2 && dst >= 0) { a64LoadFVal(enc, mod, fn, a0, 16); a64LoadFVal(enc, mod, fn, a1, 17); enc.fop2(16, 16, 17, opc, is64); a64StoreFVal(enc, mod, fn, dst, 16); }
          } else if (extra == BUILTIN_F64_FLOOR || extra == BUILTIN_F32_FLOOR || extra == BUILTIN_F64_CEIL || extra == BUILTIN_F32_CEIL || extra == BUILTIN_F64_TRUNC || extra == BUILTIN_F32_TRUNC || extra == BUILTIN_F64_NEAREST || extra == BUILTIN_F32_NEAREST) {
            let is64 = extra == BUILTIN_F64_FLOOR || extra == BUILTIN_F64_CEIL || extra == BUILTIN_F64_TRUNC || extra == BUILTIN_F64_NEAREST;
            let rm = 2 if (extra == BUILTIN_F64_FLOOR || extra == BUILTIN_F32_FLOOR) else (1 if (extra == BUILTIN_F64_CEIL || extra == BUILTIN_F32_CEIL) else (3 if (extra == BUILTIN_F64_TRUNC || extra == BUILTIN_F32_TRUNC) else 0));
            if (a0 >= 0 && dst >= 0) { a64LoadFVal(enc, mod, fn, a0, 16); enc.frint(16, 16, rm, is64); a64StoreFVal(enc, mod, fn, dst, 16); }
          } else if (extra == BUILTIN_CLZ32 || extra == BUILTIN_CLZ64) {
            if (a0 >= 0 && dst >= 0) {
              let opc = (0xdac01000 as i32) if extra == BUILTIN_CLZ64 else 0x5ac01000;
              a64LoadVal(enc, a0, A64_TMP0);
              enc.insn(opc | (A64_TMP0 << 5) | A64_TMP0);
              a64StoreVal(enc, dst, A64_TMP0);
            }
          } else if (extra == BUILTIN_CTZ32 || extra == BUILTIN_CTZ64) {
            if (a0 >= 0 && dst >= 0) {
              let rbitOpc = (0xdac00000 as i32) if extra == BUILTIN_CTZ64 else 0x5ac00000;
              let clzOpc = (0xdac01000 as i32) if extra == BUILTIN_CTZ64 else 0x5ac01000;
              a64LoadVal(enc, a0, A64_TMP0);
              enc.insn(rbitOpc | (A64_TMP0 << 5) | A64_TMP0);
              enc.insn(clzOpc | (A64_TMP0 << 5) | A64_TMP0);
              a64StoreVal(enc, dst, A64_TMP0);
            }
          } else if (extra == BUILTIN_POPCNT32 || extra == BUILTIN_POPCNT64) {
            if (a0 >= 0 && dst >= 0) {
              let lLoop = enc.newLabel();
              let lDone = enc.newLabel();
              a64LoadVal(enc, a0, A64_TMP0);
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
              a64StoreVal(enc, dst, A64_TMP2);
            }
          } else if (extra == BUILTIN_ROTL32 || extra == BUILTIN_ROTL64 || extra == BUILTIN_ROTR32 || extra == BUILTIN_ROTR64) {
            if (ac >= 2 && dst >= 0) {
              let is64 = extra == BUILTIN_ROTL64 || extra == BUILTIN_ROTR64;
              let isRotl = extra == BUILTIN_ROTL32 || extra == BUILTIN_ROTL64;
              let rorOpc = (0x9ac02c00 as i32) if is64 else 0x1ac02c00;
              a64LoadVal(enc, a0, A64_TMP0);
              a64LoadVal(enc, a1, A64_TMP1);
              if (isRotl) enc.subRR(A64_TMP1, A64_XZR, A64_TMP1);
              enc.insn(rorOpc | (A64_TMP1 << 16) | (A64_TMP0 << 5) | A64_TMP0);
              a64StoreVal(enc, dst, A64_TMP0);
            }
          }
        }

        ii = fn.instNext[ii];
      }

      // Block terminator
      let term = fn.blkTermOp[bi];
      if (term == TERM_JMP) {
        let s0 = fn.blkSucc0[bi];
        a64EmitEdgeArgs(enc, fn, fn.blkArg0Start[bi], fn.blkArg0Count[bi], s0);
        if (s0 >= 0 && s0 < fn.blkCount) enc.bLbl(blkLabels[s0]);
      } else if (term == TERM_BR) {
        let cv = fn.blkCondVal[bi];
        let s0 = fn.blkSucc0[bi];
        let s1 = fn.blkSucc1[bi];
        let lThen = enc.newLabel();
        let lElse = enc.newLabel();
        if (cv >= 0) a64LoadVal(enc, cv, A64_TMP0);
        else enc.movz(A64_TMP0, 0, 0);
        enc.cmpImm(A64_TMP0, 0);
        enc.bCondLbl(A64_NE, lThen);
        enc.bLbl(lElse);
        enc.bindLabel(lThen);
        a64EmitEdgeArgs(enc, fn, fn.blkArg0Start[bi], fn.blkArg0Count[bi], s0);
        if (s0 >= 0 && s0 < fn.blkCount) enc.bLbl(blkLabels[s0]);
        enc.bindLabel(lElse);
        a64EmitEdgeArgs(enc, fn, fn.blkArg1Start[bi], fn.blkArg1Count[bi], s1);
        if (s1 >= 0 && s1 < fn.blkCount) enc.bLbl(blkLabels[s1]);
      } else if (term == TERM_SWITCH) {
        let cv = fn.blkCondVal[bi];
        let defBlk = fn.blkSucc0[bi];
        let swStart = fn.blkSwitchStart[bi];
        let swCnt = fn.blkSwitchCount[bi];
        if (cv >= 0) a64LoadVal(enc, cv, A64_TMP0);
        else enc.movz(A64_TMP0, 0, 0);
        for (let si = 0; si < swCnt; si += 1) {
          let sv = fn.switchVals[swStart + si];
          let tb = fn.switchTargets[swStart + si];
          enc.movImm64(A64_TMP1, sv);
          enc.cmpRR(A64_TMP0, A64_TMP1);
          if (tb >= 0 && tb < fn.blkCount) enc.bCondLbl(A64_EQ, blkLabels[tb]);
        }
        if (defBlk >= 0 && defBlk < fn.blkCount) enc.bLbl(blkLabels[defBlk]);
      } else if (term == TERM_RET) {
        let rv = fn.blkRetVal[bi];
        if (rv >= 0 && fn.retTy != MIR_TY_VOID) {
          if (a64TyIsFloat(mod, fn.retTy)) a64LoadFVal(enc, mod, fn, rv, 0);
          else a64LoadVal(enc, rv, 0);
        }
        enc.addImm(A64_SP, A64_SP, stackBytes);
        enc.ldpPost(A64_MEM_BASE, A64_XZR, A64_SP, 16);
        enc.ldpPost(A64_FP, A64_LR, A64_SP, 16);
        enc.ret();
      } else if (term == TERM_UNREACHABLE) {
        enc.brk(0);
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
    enc.adrLbl(A64_MEM_BASE, memLbl);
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
      a64EmitFunc(enc, mod, fn, fnLabels, strOffsets, memLbl);
      fnSizes[fi] = enc.pos() - fnOffs[fi];
    }

    // Inline zero-page linear memory anchor right after code (aligned 16)
    while ((enc.pos() & 15) != 0) enc.insn(0xd503201f as i32); // nop
    enc.bindLabel(memLbl);
    for (let i = 0; i < 4; i += 1) enc.insn(0);

    enc.resolve();

    let text = enc.code;
    let bssSize = (64 * 1024) as i64;
    let layout = new Elf64ExeLayout(text.len as i64, rodata.len as i64, data.len as i64, bssSize);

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

    // Build .strtab & .symtab (STN_UNDEF, _start, then functions)
    let strtab = new ByteBuffer(256);
    strtab.writeByte(0);
    let symtab = new ByteBuffer(256);
    a64WriteSym(symtab, 0, 0, 0, 0 as i64, 0 as i64);
    let nmStart = strtab.len as i32; strtab.writeString("_start" as u8*); strtab.writeByte(0);
    a64WriteSym(symtab, nmStart, 0x12, 1, layout.textVaddr, 16 as i64); // STB_GLOBAL | STT_FUNC
    for (let fi = 0; fi < mod.fnCount; fi += 1) {
      let fn = mod.getFunc(fi);
      if (fn.linkage == LINK_IMPORT) continue;
      let nm = strtab.len as i32;
      if (fn.namePtr != 0 && fn.nameLen > 0) strtab.writeBytes(fn.namePtr as u8*, fn.nameLen as isize);
      strtab.writeByte(0);
      let bind = 0x10 if fn.linkage == LINK_EXPORT else 0x00;
      a64WriteSym(symtab, nm, bind | 0x02, 1, layout.textVaddr + (fnOffs[fi] as i64), fnSizes[fi] as i64);
    }

    let out = new ByteBuffer((layout.dataOff + layout.rwFileSize + 2048) as isize);
    for (let i = 0; i < 64; i += 1) out.writeByte(0);
    a64WritePhdr(out, 1, 5, 0 as i64, ELF64_BASE_VADDR, layout.rxFileSize, layout.rxFileSize, ELF64_PAGE_SIZE);
    a64WritePhdr(out, 1, 6, layout.dataOff, layout.dataVaddr, layout.rwFileSize, layout.rwMemSize, ELF64_PAGE_SIZE);
    a64WritePhdr(out, 0x6474e551, 6, 0 as i64, 0 as i64, 0 as i64, 0 as i64, 16 as i64);

    while ((out.len as i64) < layout.textOff) out.writeByte(0);
    if (text.len > 0) out.writeBytes(text.data, text.len);
    while ((out.len as i64) < layout.rodataOff) out.writeByte(0);
    if (rodata.len > 0) out.writeBytes(rodata.data, rodata.len);
    while ((out.len as i64) < layout.dataOff) out.writeByte(0);
    if (data.len > 0) out.writeBytes(data.data, data.len);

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
    a64W16(hdr, 3);
    a64W16(hdr, 64);
    a64W16(hdr, 8);
    a64W16(hdr, 7);
    copyBytes(out.data as usize, hdr.data as usize, 64);
    return out;
  }
}

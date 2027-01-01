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
  BUILTIN_F32_MAX,
  BUILTIN_F32_MIN,
  BUILTIN_F32_SQRT,
  BUILTIN_F64_ABS,
  BUILTIN_F64_MAX,
  BUILTIN_F64_MIN,
  BUILTIN_F64_SQRT,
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
  MO_ACQ,
  MO_REL,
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
import { alignUpI64, ELF64_PAGE_SIZE, SHN_ABS, STACKMAP_ENTRY_SIZE, StackMapBuilder } from "./elf64";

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
const RV_T4: i32 = 29;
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
  jtOff: i32*;
  jtBaseLbl: i32*;
  jtTgtLbl: i32*;
  jtCount: i32;
  jtCap: i32;

  constructor(cap: isize, is64: bool) {
    this.code = new ByteBuffer(cap);
    this.is64 = is64;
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
      this.fixArg = alloc(64 * 4) as i32*;
      this.jtOff = alloc(64 * 4) as i32*;
      this.jtBaseLbl = alloc(64 * 4) as i32*;
      this.jtTgtLbl = alloc(64 * 4) as i32*;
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

  addJtFixup(off: i32, baseLbl: i32, tgtLbl: i32): void {
    let i = this.jtCount;
    if (i + 1 > this.jtCap) {
      let nc = this.jtCap * 2;
      this.jtOff = rvGrowI32(this.jtOff, this.jtCount, nc);
      this.jtBaseLbl = rvGrowI32(this.jtBaseLbl, this.jtCount, nc);
      this.jtTgtLbl = rvGrowI32(this.jtTgtLbl, this.jtCount, nc);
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
    for (let i = 0; i < this.jtCount; i += 1) {
      unsafe {
        let baseOff = this.lblOff[this.jtBaseLbl[i]];
        let tgtOff = this.lblOff[this.jtTgtLbl[i]];
        if (baseOff >= 0 && tgtOff >= 0) rvPatch32(this.code, this.jtOff[i], tgtOff - baseOff);
      }
    }
  }

  patchAuipcAddiLbl(lbl: i32, textVa: i64, targetVa: i64): void {
    for (let i = 0; i < this.fixCount; i += 1) {
      unsafe {
        if (this.fixKind[i] == 2 && this.fixLbl[i] == lbl) {
          let off = this.fixOff[i];
          let rd = this.fixArg[i] & 31;
          let delta = (targetVa - (textVa + (off as i64))) as i32;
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

function rvPow2Shift(v: i64): i32 {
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

// ─── Hot-Value Callee-Saved Register Allocator (s2..s11 = x18..x27) ──────────
class RvRegAlloc {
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
      this.usedRegs = alloc(12 * 4) as i32*;
      this.constKnown = alloc((vc + 1) as usize) as u8*;
      this.constVal = alloc(((vc + 1) as usize) * 8) as i64*;
      for (let v = 0; v <= vc; v += 1) {
        this.valReg[v] = -1;
        this.constKnown[v] = 0u8;
        this.constVal[v] = 0 as i64;
      }
      if (vc <= 0 || bc <= 0) return;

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
          if (!rvTyIsFloat(mod, pty) && pty >= 0 && pty < mod.tyCount && mod.tyKind[pty] != MIR_TY_VOID) {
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

      // Scan instructions for defs, loop-weighted uses, and single-def CONST_INT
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

      for (let v = 0; v < vc; v += 1) {
        if (defCnt[v] != 1 || isBlkParam[v] != 0u8 || isFnParam[v] != 0u8) {
          this.constKnown[v] = 0u8;
        }
      }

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

      // Exact block gen/kill bitmasks over the top 32 candidates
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

      // Interference graph by walking each block backwards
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
            instList = rvGrowI32(instList, nInst, nc);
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

      // Greedy coloring in descending hotness order into s2..s11 (x18..x27, 10 regs)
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
        for (let r = 0; r < 10; r += 1) {
          if ((forbidden & (1 << r)) == 0) {
            chosen = r;
            break;
          }
        }
        if (chosen >= 0) {
          color[c] = chosen;
          this.valReg[candVal[c]] = 18 + chosen;
          usedMask = usedMask | (1 << chosen);
        }
      }
      for (let r = 0; r < 10; r += 1) {
        if ((usedMask & (1 << r)) != 0) {
          this.usedRegs[this.usedCount] = 18 + r;
          this.usedCount += 1;
        }
      }
    }
  }
}

function rvSlotOff(valId: i32, savedBytes: i32): i32 { return savedBytes + (valId + 1) * 8; }
function rvLoadVal(enc: RvEnc, ra: RvRegAlloc, savedBytes: i32, valId: i32, rd: i32): void {
  if (valId >= 0 && valId < ra.valCount) {
    unsafe {
      let hr = ra.valReg[valId];
      if (hr >= 0) { enc.mv(rd, hr); return; }
    }
  }
  enc.ldWord(rd, RV_S0, -rvSlotOff(valId, savedBytes));
}
function rvStoreVal(enc: RvEnc, ra: RvRegAlloc, savedBytes: i32, valId: i32, rs: i32): void {
  if (valId >= 0 && valId < ra.valCount) {
    unsafe {
      let hr = ra.valReg[valId];
      if (hr >= 0) { enc.mv(hr, rs); return; }
    }
  }
  enc.stWord(rs, RV_S0, -rvSlotOff(valId, savedBytes));
}

function rvLoadF(enc: RvEnc, savedBytes: i32, valId: i32, fd: i32, is64: bool): void {
  let off = -rvSlotOff(valId, savedBytes);
  let f3 = 3 if is64 else 2;
  if (off >= -2048 && off < 2048) enc.insn(encI(0x07, fd, f3, RV_S0, off));
  else { enc.li32(RV_T3, off); enc.insn(encR(0x33, RV_T3, 0, RV_S0, RV_T3, 0)); enc.insn(encI(0x07, fd, f3, RV_T3, 0)); }
}

function rvStoreF(enc: RvEnc, savedBytes: i32, valId: i32, fs: i32, is64: bool): void {
  let off = -rvSlotOff(valId, savedBytes);
  let f3 = 3 if is64 else 2;
  if (off >= -2048 && off < 2048) enc.insn(encS(0x27, f3, RV_S0, fs, off));
  else { enc.li32(RV_T3, off); enc.insn(encR(0x33, RV_T3, 0, RV_S0, RV_T3, 0)); enc.insn(encS(0x27, f3, RV_T3, fs, 0)); }
}

function rvF64BitsToF32Bits(ib: i64): i64 {
  unsafe {
    let p = alloc(4);
    (p as f32*)[0] = bitsToF64(ib) as f32;
    return ((p as u32*)[0]) as i64;
  }
}

function rvEmitEdgeArgs(enc: RvEnc, fn: MirFunc, ra: RvRegAlloc, savedBytes: i32, argStart: i32, argCnt: i32, targetBlk: i32): void {
  if (argCnt <= 0 || targetBlk < 0 || targetBlk >= fn.blkCount) return;
  unsafe {
    let pStart = fn.blkParamStart[targetBlk];
    let pCnt = fn.blkParamCount[targetBlk];
    let n = argCnt if argCnt < pCnt else pCnt;
    let stageBase = savedBytes + (fn.valCount + 16) * 8;
    for (let i = 0; i < n; i += 1) {
      rvLoadVal(enc, ra, savedBytes, fn.argPool[argStart + i], RV_T0);
      enc.stWord(RV_T0, RV_S0, -(stageBase + i * 8));
    }
    for (let i = 0; i < n; i += 1) {
      enc.ldWord(RV_T0, RV_S0, -(stageBase + i * 8));
      rvStoreVal(enc, ra, savedBytes, fn.argPool[pStart + i], RV_T0);
    }
  }
}

function rvEmitFunc(enc: RvEnc, mod: MirModule, fn: MirFunc, fnLabels: i32*, strOffsets: i32*, memLbl: i32, stackmap: StackMapBuilder?): void {
  unsafe {
    let ra = new RvRegAlloc(mod, fn);
    let saveList = alloc(16 * 4) as i32*;
    saveList[0] = RV_RA;
    saveList[1] = RV_S0;
    saveList[2] = RV_S1;
    for (let ri = 0; ri < ra.usedCount; ri += 1) saveList[3 + ri] = ra.usedRegs[ri];
    let totalSaved = 3 + ra.usedCount;
    let wordBytes = 8 if enc.is64 else 4;
    let savedBytes = ((totalSaved * wordBytes + 15) / 16) * 16;

    let nSlots = fn.valCount + 32;
    let frameSize = ((nSlots * 8 + 15) / 16) * 16;

    // Prologue: save ra, s0, s1 + used s2..s11 maintaining 16-byte SP alignment
    enc.addi(RV_SP, RV_SP, -savedBytes);
    for (let si = 0; si < totalSaved; si += 1) {
      enc.stWord(saveList[si], RV_SP, savedBytes - (si + 1) * wordBytes);
    }
    enc.addi(RV_S0, RV_SP, savedBytes);
    enc.addi(RV_SP, RV_SP, -frameSize);
    enc.auipcAddiLbl(RV_S1, memLbl);

    // Spill / move incoming args
    let gi = 0;
    let fi = 0;
    for (let p = 0; p < fn.paramCount; p += 1) {
      let pv = fn.paramValStart + p;
      let pty = fn.valTy[pv];
      if (rvTyIsFloat(mod, pty)) {
        if (fi < 8) { rvStoreF(enc, savedBytes, pv, RV_FA0 + fi, rvTyIsF64(mod, pty)); fi += 1; }
      } else {
        if (gi < 8) { rvStoreVal(enc, ra, savedBytes, pv, RV_A0 + gi); gi += 1; }
      }
    }

    let blkLabels = alloc(((fn.blkCount + 1) as usize) * 4) as i32*;
    for (let bi = 0; bi < fn.blkCount; bi += 1) blkLabels[bi] = enc.newLabel();
    let localOff = ((mod.globalCount * 8 + 15) & (-16));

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
        } else if (op == MIR_OP_CONST_INT || op == MIR_OP_CONST_BOOL || op == MIR_OP_CONST_NULL || op == MIR_OP_CONST_FLOAT || op == MIR_OP_FN_ADDR) {
          let v = imm if op != MIR_OP_CONST_NULL else (0 as i64);
          if (op == MIR_OP_CONST_FLOAT && !rvTyIsF64(mod, ty)) v = rvF64BitsToF32Bits(imm);
          if (op == MIR_OP_FN_ADDR) v = extra as i64;
          enc.li64(RV_T0, v);
          if (dst >= 0) rvStoreVal(enc, ra, savedBytes, dst, RV_T0);
        } else if (op == MIR_OP_STR_ADDR) {
          let so = strOffsets[extra] if extra >= 0 && extra < mod.strCount else 0;
          enc.li32(RV_T0, so);
          if (dst >= 0) rvStoreVal(enc, ra, savedBytes, dst, RV_T0);
        } else if (op == MIR_OP_COPY) {
          if (a0 >= 0 && dst >= 0) { rvLoadVal(enc, ra, savedBytes, a0, RV_T0); rvStoreVal(enc, ra, savedBytes, dst, RV_T0); }
        } else if (op == MIR_OP_SELECT || op == MIR_OP_SELECT_CT) {
          if (ac >= 3 && dst >= 0) {
            let lElse = enc.newLabel();
            let lDone = enc.newLabel();
            rvLoadVal(enc, ra, savedBytes, a0, RV_T0);
            enc.bLbl(0, RV_T0, RV_ZERO, lElse);
            rvLoadVal(enc, ra, savedBytes, a1, RV_T0);
            enc.jalLbl(RV_ZERO, lDone);
            enc.bindLabel(lElse);
            rvLoadVal(enc, ra, savedBytes, a2, RV_T0);
            enc.bindLabel(lDone);
            rvStoreVal(enc, ra, savedBytes, dst, RV_T0);
          }
        } else if (op >= MIR_OP_ADD && op <= MIR_OP_LSHR) {
          if (ac >= 2 && dst >= 0) {
            let handled = false;
            if ((op == MIR_OP_UDIV || op == MIR_OP_UREM || op == MIR_OP_SDIV || op == MIR_OP_SREM) &&
                a1 >= 0 && a1 < ra.valCount && ra.constKnown[a1] != 0u8) {
              let bits = rvTyBits(mod, ty);
              let is64Op = enc.is64 && bits > 32;
              let rawD = ra.constVal[a1];
              let dSigned = rawD if is64Op else ((rawD as i32) as i64);
              let regW = 64 if enc.is64 else 32;
              let sh = -1;
              if (op == MIR_OP_UDIV || op == MIR_OP_UREM) {
                let dU = dSigned if is64Op else ((rawD as u32) as i64);
                if (dU > (0 as i64)) sh = rvPow2Shift(dU);
                if (sh == 0) {
                  if (op == MIR_OP_UDIV) {
                    rvLoadVal(enc, ra, savedBytes, a0, RV_T0);
                    if (enc.is64 && !is64Op) {
                      enc.insn(encI(0x13, RV_T0, 1, RV_T0, 32));
                      enc.insn(encI(0x13, RV_T0, 5, RV_T0, 32));
                    }
                  } else {
                    enc.mv(RV_T0, RV_ZERO);
                  }
                  rvStoreVal(enc, ra, savedBytes, dst, RV_T0);
                  handled = true;
                } else if (sh > 0 && sh < (63 if is64Op else 32)) {
                  rvLoadVal(enc, ra, savedBytes, a0, RV_T0);
                  if (op == MIR_OP_UDIV) {
                    if (enc.is64 && !is64Op) {
                      enc.insn(encI(0x13, RV_T0, 1, RV_T0, 32));
                      enc.insn(encI(0x13, RV_T0, 5, RV_T0, 32));
                    }
                    enc.insn(encI(0x13, RV_T0, 5, RV_T0, sh)); // srli
                  } else {
                    let mask = ((1 as i64) << (sh as i64)) - (1 as i64);
                    if (mask <= (2047 as i64)) {
                      enc.insn(encI(0x13, RV_T0, 7, RV_T0, mask as i32)); // andi
                    } else {
                      enc.li64(RV_T1, mask);
                      enc.insn(encR(0x33, RV_T0, 7, RV_T0, RV_T1, 0x00)); // and
                    }
                  }
                  rvStoreVal(enc, ra, savedBytes, dst, RV_T0);
                  handled = true;
                }
              } else if (dSigned > (0 as i64)) {
                sh = rvPow2Shift(dSigned);
                if (sh == 0) {
                  if (op == MIR_OP_SDIV) {
                    rvLoadVal(enc, ra, savedBytes, a0, RV_T0);
                    if (enc.is64 && !is64Op) {
                      enc.insn(encI(0x13, RV_T0, 1, RV_T0, 32));
                      enc.insn(encI(0x13, RV_T0, 5, RV_T0, 32 | 0x400));
                    }
                  } else {
                    enc.mv(RV_T0, RV_ZERO);
                  }
                  rvStoreVal(enc, ra, savedBytes, dst, RV_T0);
                  handled = true;
                } else if (sh > 0 && sh <= (62 if is64Op else 30)) {
                  rvLoadVal(enc, ra, savedBytes, a0, RV_T0);
                  if (enc.is64 && !is64Op) {
                    enc.insn(encI(0x13, RV_T0, 1, RV_T0, 32));
                    enc.insn(encI(0x13, RV_T0, 5, RV_T0, 32 | 0x400));
                  }
                  if (op == MIR_OP_SREM) enc.mv(RV_T2, RV_T0);
                  enc.insn(encI(0x13, RV_T1, 5, RV_T0, (regW - 1) | 0x400)); // srai t1, t0, W-1
                  enc.insn(encI(0x13, RV_T1, 5, RV_T1, regW - sh));          // srli t1, t1, W-sh
                  enc.insn(encR(0x33, RV_T0, 0, RV_T0, RV_T1, 0x00));        // add t0, t0, t1
                  enc.insn(encI(0x13, RV_T0, 5, RV_T0, sh | 0x400));         // srai t0, t0, sh
                  if (op == MIR_OP_SREM) {
                    enc.insn(encI(0x13, RV_T0, 1, RV_T0, sh));               // slli t0, t0, sh
                    enc.insn(encR(0x33, RV_T0, 0, RV_T2, RV_T0, 0x20));      // sub t0, t2, t0
                  }
                  rvStoreVal(enc, ra, savedBytes, dst, RV_T0);
                  handled = true;
                }
              }
            }
            if (!handled) {
              rvLoadVal(enc, ra, savedBytes, a0, RV_T0);
              rvLoadVal(enc, ra, savedBytes, a1, RV_T1);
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
              rvStoreVal(enc, ra, savedBytes, dst, RV_T0);
            }
          }
        } else if (op == MIR_OP_NEG || op == MIR_OP_BITNOT || op == MIR_OP_LNOT) {
          if (a0 >= 0 && dst >= 0) {
            rvLoadVal(enc, ra, savedBytes, a0, RV_T0);
            if (op == MIR_OP_NEG) enc.insn(encR(0x33, RV_T0, 0, RV_ZERO, RV_T0, 0x20));
            else if (op == MIR_OP_BITNOT) enc.insn(encI(0x13, RV_T0, 4, RV_T0, -1));
            else enc.insn(encI(0x13, RV_T0, 3, RV_T0, 1)); // sltiu t0, t0, 1
            rvStoreVal(enc, ra, savedBytes, dst, RV_T0);
          }
        } else if (op >= MIR_OP_FADD && op <= MIR_OP_FDIV) {
          if (ac >= 2 && dst >= 0) {
            let is64 = rvTyIsF64(mod, ty) && enc.is64;
            let f7 = 0x01 if op == MIR_OP_FADD else (0x05 if op == MIR_OP_FSUB else (0x09 if op == MIR_OP_FMUL else 0x0d));
            rvLoadF(enc, savedBytes, a0, RV_FT0, is64);
            rvLoadF(enc, savedBytes, a1, RV_FT1, is64);
            enc.insn(encR(0x53, RV_FT0, 7, RV_FT0, RV_FT1, f7 if is64 else (f7 - 1)));
            rvStoreF(enc, savedBytes, dst, RV_FT0, is64);
          }
        } else if (op == MIR_OP_FMA) {
          if (ac >= 3 && dst >= 0) {
            let is64 = rvTyIsF64(mod, ty) && enc.is64;
            rvLoadF(enc, savedBytes, a0, RV_FT0, is64);
            rvLoadF(enc, savedBytes, a1, RV_FT1, is64);
            rvLoadF(enc, savedBytes, a2, RV_FT2, is64);
            enc.insn(encR4(0x43, RV_FT0, 7, RV_FT0, RV_FT1, RV_FT2, 1 if is64 else 0)); // fmadd
            rvStoreF(enc, savedBytes, dst, RV_FT0, is64);
          }
        } else if (op == MIR_OP_FNEG) {
          if (a0 >= 0 && dst >= 0) {
            let is64 = rvTyIsF64(mod, ty) && enc.is64;
            rvLoadF(enc, savedBytes, a0, RV_FT0, is64);
            enc.insn(encR(0x53, RV_FT0, 1, RV_FT0, RV_FT0, 0x11 if is64 else 0x10)); // fsgnjn
            rvStoreF(enc, savedBytes, dst, RV_FT0, is64);
          }
        } else if (op == MIR_OP_ICMP) {
          if (ac >= 2 && dst >= 0) {
            rvLoadVal(enc, ra, savedBytes, a0, RV_T0);
            rvLoadVal(enc, ra, savedBytes, a1, RV_T1);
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
            rvStoreVal(enc, ra, savedBytes, dst, RV_T0);
          }
        } else if (op == MIR_OP_FCMP) {
          if (ac >= 2 && dst >= 0) {
            let is64 = rvTyIsF64(mod, fn.valTy[a0]) && enc.is64;
            let f7 = 0x51 if is64 else 0x50;
            rvLoadF(enc, savedBytes, a0, RV_FT0, is64);
            rvLoadF(enc, savedBytes, a1, RV_FT1, is64);
            if (extra == MIR_CC_EQ) enc.insn(encR(0x53, RV_T0, 2, RV_FT0, RV_FT1, f7));
            else if (extra == MIR_CC_NE) { enc.insn(encR(0x53, RV_T0, 2, RV_FT0, RV_FT1, f7)); enc.insn(encI(0x13, RV_T0, 4, RV_T0, 1)); }
            else if (extra == MIR_CC_SLT || extra == MIR_CC_ULT) enc.insn(encR(0x53, RV_T0, 1, RV_FT0, RV_FT1, f7));
            else if (extra == MIR_CC_SLE || extra == MIR_CC_ULE) enc.insn(encR(0x53, RV_T0, 0, RV_FT0, RV_FT1, f7));
            else if (extra == MIR_CC_SGT || extra == MIR_CC_UGT) enc.insn(encR(0x53, RV_T0, 1, RV_FT1, RV_FT0, f7));
            else enc.insn(encR(0x53, RV_T0, 0, RV_FT1, RV_FT0, f7));
            rvStoreVal(enc, ra, savedBytes, dst, RV_T0);
          }
        } else if (op == MIR_OP_CAST) {
          if (a0 >= 0 && dst >= 0) {
            let is64 = rvTyIsF64(mod, ty) && enc.is64;
            if (extra == CAST_SITOFP || extra == CAST_UITOFP) {
              rvLoadVal(enc, ra, savedBytes, a0, RV_T0);
              let rs2 = 0 if extra == CAST_SITOFP else 1;
              enc.insn(encR(0x53, RV_FT0, 7, RV_T0, rs2, 0x69 if is64 else 0x68));
              rvStoreF(enc, savedBytes, dst, RV_FT0, is64);
            } else if (extra == CAST_FPTOSI || extra == CAST_FPTOUI) {
              let sf64 = rvTyIsF64(mod, fn.valTy[a0]) && enc.is64;
              rvLoadF(enc, savedBytes, a0, RV_FT0, sf64);
              let rs2 = 0 if extra == CAST_FPTOSI else 1;
              enc.insn(encR(0x53, RV_T0, 1, RV_FT0, rs2, 0x61 if sf64 else 0x60));
              rvStoreVal(enc, ra, savedBytes, dst, RV_T0);
            } else if (extra == CAST_FPEXT && enc.is64) {
              rvLoadF(enc, savedBytes, a0, RV_FT0, false);
              enc.insn(encR(0x53, RV_FT0, 7, RV_FT0, 0, 0x21)); // fcvt.d.s
              rvStoreF(enc, savedBytes, dst, RV_FT0, true);
            } else if (extra == CAST_FPTRUNC && enc.is64) {
              rvLoadF(enc, savedBytes, a0, RV_FT0, true);
              enc.insn(encR(0x53, RV_FT0, 7, RV_FT0, 1, 0x20)); // fcvt.s.d
              rvStoreF(enc, savedBytes, dst, RV_FT0, false);
            } else if (extra == CAST_ZEXT || extra == CAST_TRUNC) {
              rvLoadVal(enc, ra, savedBytes, a0, RV_T0);
              let b = rvTyBits(mod, ty if extra == CAST_TRUNC else fn.valTy[a0]);
              if (b <= 8) enc.insn(encI(0x13, RV_T0, 7, RV_T0, 0xff));
              else if (b <= 16) { enc.insn(encI(0x13, RV_T0, 1, RV_T0, 16)); enc.insn(encI(0x13, RV_T0, 5, RV_T0, 16)); }
              rvStoreVal(enc, ra, savedBytes, dst, RV_T0);
            } else if (extra == CAST_SEXT) {
              rvLoadVal(enc, ra, savedBytes, a0, RV_T0);
              let b = rvTyBits(mod, fn.valTy[a0]);
              let sh = (64 - b) if enc.is64 else (32 - b);
              if (sh > 0 && sh < (64 if enc.is64 else 32)) {
                enc.insn(encI(0x13, RV_T0, 1, RV_T0, sh));
                enc.insn(encI(0x13, RV_T0, 5, RV_T0, sh | 0x400));
              }
              rvStoreVal(enc, ra, savedBytes, dst, RV_T0);
            } else {
              rvLoadVal(enc, ra, savedBytes, a0, RV_T0);
              rvStoreVal(enc, ra, savedBytes, dst, RV_T0);
            }
          }
        } else if (op == MIR_OP_STACK_SLOT) {
          let sz = ((extra if extra > 0 else 8) + 7) & (-8);
          localOff += sz;
          if (dst >= 0) { enc.li32(RV_T0, localOff); rvStoreVal(enc, ra, savedBytes, dst, RV_T0); }
        } else if (op == MIR_OP_ATOMIC_LOAD) {
          if (dst >= 0) {
            if (a0 >= 0) rvLoadVal(enc, ra, savedBytes, a0, RV_T1);
            else enc.mv(RV_T1, RV_ZERO);
            enc.insn(encR(0x33, RV_T1, 0, RV_S1, RV_T1, 0));
            let b = rvTyBits(mod, ty);
            let f3 = 4 if b <= 8 else (5 if b <= 16 else (2 if (b <= 32 || !enc.is64) else 3));
            let mo = instMemOrder(fn.instFlags[ii] as i32);
            if (mo != MO_RELAXED && mo != MO_ACQ) enc.fence();
            enc.insn(encI(0x03, RV_T0, f3, RV_T1, 0));
            if (mo != MO_RELAXED) enc.fence();
            rvStoreVal(enc, ra, savedBytes, dst, RV_T0);
          }
        } else if (op == MIR_OP_STACK_LOAD || op == MIR_OP_LOAD || op == MIR_OP_GLOBAL_LOAD) {
          if (dst >= 0) {
            if (op == MIR_OP_GLOBAL_LOAD) enc.li32(RV_T1, extra * 8);
            else if (a0 >= 0) rvLoadVal(enc, ra, savedBytes, a0, RV_T1);
            else enc.mv(RV_T1, RV_ZERO);
            enc.insn(encR(0x33, RV_T1, 0, RV_S1, RV_T1, 0));
            let b = rvTyBits(mod, ty);
            let f3 = 4 if b <= 8 else (5 if b <= 16 else (2 if (b <= 32 || !enc.is64) else 3));
            enc.insn(encI(0x03, RV_T0, f3, RV_T1, 0));
            rvStoreVal(enc, ra, savedBytes, dst, RV_T0);
          }
        } else if (op == MIR_OP_ATOMIC_STORE) {
          if (ac >= 2) {
            rvLoadVal(enc, ra, savedBytes, a0, RV_T1);
            enc.insn(encR(0x33, RV_T1, 0, RV_S1, RV_T1, 0));
            rvLoadVal(enc, ra, savedBytes, a1, RV_T0);
            let b = rvTyBits(mod, fn.valTy[a1]);
            let f3 = 0 if b <= 8 else (1 if b <= 16 else (2 if (b <= 32 || !enc.is64) else 3));
            let mo = instMemOrder(fn.instFlags[ii] as i32);
            if (mo != MO_RELAXED) enc.fence();
            enc.insn(encS(0x23, f3, RV_T1, RV_T0, 0));
            if (mo != MO_RELAXED && mo != MO_REL) enc.fence();
          }
        } else if (op == MIR_OP_ATOMIC_CAS) {
          if (ac >= 3 && dst >= 0) {
            let b = rvTyBits(mod, ty);
            let is64 = enc.is64 && b > 32;
            let f3 = 3 if is64 else 2;
            rvLoadVal(enc, ra, savedBytes, a0, RV_T1);
            enc.insn(encR(0x33, RV_T1, 0, RV_S1, RV_T1, 0));
            rvLoadVal(enc, ra, savedBytes, a1, RV_T2);
            if (enc.is64 && !is64) {
              enc.insn(encI(0x13, RV_T2, 1, RV_T2, 32));
              enc.insn(encI(0x13, RV_T2, 5, RV_T2, 32 | 0x400));
            }
            rvLoadVal(enc, ra, savedBytes, a2, RV_T4);
            let lLoop = enc.newLabel();
            let lDone = enc.newLabel();
            enc.bindLabel(lLoop);
            enc.insn(encR(0x2f, RV_T0, f3, RV_T1, RV_ZERO, 0x0b)); // lr.{w,d}.aqrl t0, (t1)
            enc.bLbl(1, RV_T0, RV_T2, lDone); // bne t0, t2, done
            enc.insn(encR(0x2f, RV_T3, f3, RV_T1, RV_T4, 0x0f));   // sc.{w,d}.aqrl t3, t4, (t1)
            enc.bLbl(1, RV_T3, RV_ZERO, lLoop); // bne t3, x0, loop
            enc.bindLabel(lDone);
            rvStoreVal(enc, ra, savedBytes, dst, RV_T0);
          }
        } else if (op == MIR_OP_ATOMIC_RMW) {
          if (ac >= 2 && dst >= 0) {
            let b = rvTyBits(mod, ty);
            let is64 = enc.is64 && b > 32;
            let f3 = 3 if is64 else 2;
            rvLoadVal(enc, ra, savedBytes, a0, RV_T1);
            enc.insn(encR(0x33, RV_T1, 0, RV_S1, RV_T1, 0));
            rvLoadVal(enc, ra, savedBytes, a1, RV_T2);
            let lLoop = enc.newLabel();
            enc.bindLabel(lLoop);
            enc.insn(encR(0x2f, RV_T0, f3, RV_T1, RV_ZERO, 0x0b)); // lr.{w,d}.aqrl t0, (t1)
            if (extra == BUILTIN_ATOMIC_ADD) {
              enc.insn(encR(0x33, RV_T4, 0, RV_T0, RV_T2, 0));
            } else if (extra == BUILTIN_ATOMIC_SUB) {
              enc.insn(encR(0x33, RV_T4, 0, RV_T0, RV_T2, 0x20));
            } else if (extra == BUILTIN_ATOMIC_AND) {
              enc.insn(encR(0x33, RV_T4, 7, RV_T0, RV_T2, 0));
            } else if (extra == BUILTIN_ATOMIC_OR) {
              enc.insn(encR(0x33, RV_T4, 6, RV_T0, RV_T2, 0));
            } else if (extra == BUILTIN_ATOMIC_XOR) {
              enc.insn(encR(0x33, RV_T4, 4, RV_T0, RV_T2, 0));
            } else if (extra == BUILTIN_ATOMIC_XCHG) {
              enc.mv(RV_T4, RV_T2);
            } else if (extra == BUILTIN_ATOMIC_MIN) {
              let lKeep = enc.newLabel();
              let lDoSc = enc.newLabel();
              if (enc.is64 && !is64) {
                enc.insn(encI(0x13, RV_T3, 1, RV_T2, 32));
                enc.insn(encI(0x13, RV_T3, 5, RV_T3, 32 | 0x400));
                enc.bLbl(4, RV_T0, RV_T3, lKeep); // blt t0, sext(t2), keep
              } else {
                enc.bLbl(4, RV_T0, RV_T2, lKeep); // blt t0, t2, keep
              }
              enc.mv(RV_T4, RV_T2);
              enc.bLbl(0, RV_ZERO, RV_ZERO, lDoSc);
              enc.bindLabel(lKeep);
              enc.mv(RV_T4, RV_T0);
              enc.bindLabel(lDoSc);
            } else if (extra == BUILTIN_ATOMIC_MAX) {
              let lKeep = enc.newLabel();
              let lDoSc = enc.newLabel();
              if (enc.is64 && !is64) {
                enc.insn(encI(0x13, RV_T3, 1, RV_T2, 32));
                enc.insn(encI(0x13, RV_T3, 5, RV_T3, 32 | 0x400));
                enc.bLbl(5, RV_T0, RV_T3, lKeep); // bge t0, sext(t2), keep
              } else {
                enc.bLbl(5, RV_T0, RV_T2, lKeep); // bge t0, t2, keep
              }
              enc.mv(RV_T4, RV_T2);
              enc.bLbl(0, RV_ZERO, RV_ZERO, lDoSc);
              enc.bindLabel(lKeep);
              enc.mv(RV_T4, RV_T0);
              enc.bindLabel(lDoSc);
            } else {
              enc.mv(RV_T4, RV_T0);
            }
            enc.insn(encR(0x2f, RV_T3, f3, RV_T1, RV_T4, 0x0f));   // sc.{w,d}.aqrl t3, t4, (t1)
            enc.bLbl(1, RV_T3, RV_ZERO, lLoop); // bne t3, x0, loop
            rvStoreVal(enc, ra, savedBytes, dst, RV_T0);
          }
        } else if (op == MIR_OP_STACK_STORE || op == MIR_OP_STORE || op == MIR_OP_GLOBAL_STORE) {
          if (op == MIR_OP_GLOBAL_STORE && a0 >= 0) {
            enc.li32(RV_T1, extra * 8);
            enc.insn(encR(0x33, RV_T1, 0, RV_S1, RV_T1, 0));
            rvLoadVal(enc, ra, savedBytes, a0, RV_T0);
            enc.stWord(RV_T0, RV_T1, 0);
          } else if (ac >= 2) {
            rvLoadVal(enc, ra, savedBytes, a0, RV_T1);
            enc.insn(encR(0x33, RV_T1, 0, RV_S1, RV_T1, 0));
            rvLoadVal(enc, ra, savedBytes, a1, RV_T0);
            let b = rvTyBits(mod, fn.valTy[a1]);
            let f3 = 0 if b <= 8 else (1 if b <= 16 else (2 if (b <= 32 || !enc.is64) else 3));
            enc.insn(encS(0x23, f3, RV_T1, RV_T0, 0));
          }
        } else if (op == MIR_OP_MEM_COPY) {
          if (ac >= 3) {
            // Overlap-safe memmove on [s1 + dst], [s1 + src], len (s1 preserved)
            rvLoadVal(enc, ra, savedBytes, a0, RV_T0);
            rvLoadVal(enc, ra, savedBytes, a1, RV_T1);
            rvLoadVal(enc, ra, savedBytes, a2, RV_T2);
            if (enc.is64) {
              enc.insn(encI(0x13, RV_T0, 1, RV_T0, 32)); enc.insn(encI(0x13, RV_T0, 5, RV_T0, 32));
              enc.insn(encI(0x13, RV_T1, 1, RV_T1, 32)); enc.insn(encI(0x13, RV_T1, 5, RV_T1, 32));
              enc.insn(encI(0x13, RV_T2, 1, RV_T2, 32)); enc.insn(encI(0x13, RV_T2, 5, RV_T2, 32));
            }
            let lFwd = enc.newLabel();
            let lBwd = enc.newLabel();
            let lDone = enc.newLabel();
            enc.bLbl(0, RV_T2, RV_ZERO, lDone); // beq len, 0, done
            enc.insn(encR(0x33, RV_T0, 0, RV_S1, RV_T0, 0));
            enc.insn(encR(0x33, RV_T1, 0, RV_S1, RV_T1, 0));
            enc.bLbl(0, RV_T0, RV_T1, lDone);    // beq dst, src, done
            enc.bLbl(6, RV_T0, RV_T1, lFwd);     // bltu dst, src, fwd
            enc.insn(encR(0x33, RV_T4, 0, RV_T1, RV_T2, 0));
            enc.bLbl(7, RV_T0, RV_T4, lFwd);     // bgeu dst, src+len, fwd
            // Backward copy
            enc.insn(encR(0x33, RV_T0, 0, RV_T0, RV_T2, 0));
            enc.insn(encI(0x13, RV_T0, 0, RV_T0, -1));
            enc.insn(encR(0x33, RV_T1, 0, RV_T1, RV_T2, 0));
            enc.insn(encI(0x13, RV_T1, 0, RV_T1, -1));
            enc.bindLabel(lBwd);
            enc.insn(encI(0x03, RV_T4, 4, RV_T1, 0)); // lbu t4, 0(t1)
            enc.insn(encS(0x23, 0, RV_T0, RV_T4, 0)); // sb t4, 0(t0)
            enc.insn(encI(0x13, RV_T0, 0, RV_T0, -1));
            enc.insn(encI(0x13, RV_T1, 0, RV_T1, -1));
            enc.insn(encI(0x13, RV_T2, 0, RV_T2, -1));
            enc.bLbl(1, RV_T2, RV_ZERO, lBwd); // bne
            enc.jalLbl(RV_ZERO, lDone);
            // Forward copy
            enc.bindLabel(lFwd);
            enc.insn(encI(0x03, RV_T4, 4, RV_T1, 0)); // lbu t4, 0(t1)
            enc.insn(encS(0x23, 0, RV_T0, RV_T4, 0)); // sb t4, 0(t0)
            enc.insn(encI(0x13, RV_T0, 0, RV_T0, 1));
            enc.insn(encI(0x13, RV_T1, 0, RV_T1, 1));
            enc.insn(encI(0x13, RV_T2, 0, RV_T2, -1));
            enc.bLbl(1, RV_T2, RV_ZERO, lFwd); // bne
            enc.bindLabel(lDone);
          }
        } else if (op == MIR_OP_MEM_FILL) {
          if (ac >= 3) {
            rvLoadVal(enc, ra, savedBytes, a0, RV_T0);
            rvLoadVal(enc, ra, savedBytes, a1, RV_T1);
            rvLoadVal(enc, ra, savedBytes, a2, RV_T2);
            if (enc.is64) {
              enc.insn(encI(0x13, RV_T0, 1, RV_T0, 32)); enc.insn(encI(0x13, RV_T0, 5, RV_T0, 32));
              enc.insn(encI(0x13, RV_T2, 1, RV_T2, 32)); enc.insn(encI(0x13, RV_T2, 5, RV_T2, 32));
            }
            enc.insn(encI(0x13, RV_T1, 7, RV_T1, 0xff)); // andi
            let lLoop = enc.newLabel();
            let lDone = enc.newLabel();
            enc.bLbl(0, RV_T2, RV_ZERO, lDone);
            enc.insn(encR(0x33, RV_T0, 0, RV_S1, RV_T0, 0));
            enc.bindLabel(lLoop);
            enc.insn(encS(0x23, 0, RV_T0, RV_T1, 0)); // sb
            enc.insn(encI(0x13, RV_T0, 0, RV_T0, 1));
            enc.insn(encI(0x13, RV_T2, 0, RV_T2, -1));
            enc.bLbl(1, RV_T2, RV_ZERO, lLoop);
            enc.bindLabel(lDone);
          }
        } else if (op == MIR_OP_MEM_ZEROIZE) {
          if (ac >= 2) {
            rvLoadVal(enc, ra, savedBytes, a0, RV_T0);
            rvLoadVal(enc, ra, savedBytes, a1, RV_T2);
            if (enc.is64) {
              enc.insn(encI(0x13, RV_T0, 1, RV_T0, 32)); enc.insn(encI(0x13, RV_T0, 5, RV_T0, 32));
              enc.insn(encI(0x13, RV_T2, 1, RV_T2, 32)); enc.insn(encI(0x13, RV_T2, 5, RV_T2, 32));
            }
            let lLoop = enc.newLabel();
            let lDone = enc.newLabel();
            enc.bLbl(0, RV_T2, RV_ZERO, lDone);
            enc.insn(encR(0x33, RV_T0, 0, RV_S1, RV_T0, 0));
            enc.bindLabel(lLoop);
            enc.insn(encS(0x23, 0, RV_T0, RV_ZERO, 0)); // sb zero, 0(t0)
            enc.insn(encI(0x13, RV_T0, 0, RV_T0, 1));
            enc.insn(encI(0x13, RV_T2, 0, RV_T2, -1));
            enc.bLbl(1, RV_T2, RV_ZERO, lLoop);
            enc.bindLabel(lDone);
          }
        } else if (op == MIR_OP_FIELD_ADDR || op == MIR_OP_INDEX_ADDR) {
          if (a0 >= 0 && dst >= 0) {
            rvLoadVal(enc, ra, savedBytes, a0, RV_T0);
            if (op == MIR_OP_FIELD_ADDR) {
              let off = mod.fieldOffset[extra] if extra >= 0 && extra < mod.fieldCount else extra;
              enc.addi(RV_T0, RV_T0, off);
            } else if (a1 >= 0) {
              rvLoadVal(enc, ra, savedBytes, a1, RV_T1);
              enc.li32(RV_T2, extra if extra > 0 else 8);
              enc.insn(encR(0x33, RV_T1, 0, RV_T1, RV_T2, 0x01));
              enc.insn(encR(0x33, RV_T0, 0, RV_T0, RV_T1, 0x00));
            }
            rvStoreVal(enc, ra, savedBytes, dst, RV_T0);
          }
        } else if (op == MIR_OP_GLOBAL_ADDR) {
          if (dst >= 0) { enc.li32(RV_T0, extra * 8); rvStoreVal(enc, ra, savedBytes, dst, RV_T0); }
        } else if (op == MIR_OP_FENCE) {
          if (instMemOrder(fn.instFlags[ii] as i32) != MO_RELAXED) enc.fence();
        } else if (op == MIR_OP_CALL || op == MIR_OP_CALL_INDIRECT) {
          let gArg = 0;
          let fArg = 0;
          let startIdx = 1 if op == MIR_OP_CALL_INDIRECT else 0;
          for (let ai = startIdx; ai < ac; ai += 1) {
            let av = fn.argPool[a0s + ai];
            if (rvTyIsFloat(mod, fn.valTy[av])) {
              if (fArg < 8) { rvLoadF(enc, savedBytes, av, RV_FA0 + fArg, rvTyIsF64(mod, fn.valTy[av]) && enc.is64); fArg += 1; }
            } else {
              if (gArg < 8) { rvLoadVal(enc, ra, savedBytes, av, RV_A0 + gArg); gArg += 1; }
            }
          }
          if (op == MIR_OP_CALL && extra >= 0 && extra < mod.fnCount) enc.jalLbl(RV_RA, fnLabels[extra]);
          else if (op == MIR_OP_CALL_INDIRECT && a0 >= 0) { rvLoadVal(enc, ra, savedBytes, a0, RV_T0); enc.jalr(RV_RA, RV_T0, 0); }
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
            sm.addEntry(enc.pos() as i64, savedBytes + frameSize, csMask, slotBitmap);
          }
          if (dst >= 0) {
            if (rvTyIsFloat(mod, ty)) rvStoreF(enc, savedBytes, dst, RV_FA0, rvTyIsF64(mod, ty) && enc.is64);
            else rvStoreVal(enc, ra, savedBytes, dst, RV_A0);
          }
        } else if (op == MIR_OP_BUILTIN) {
          if (extra == BUILTIN_TRAP) enc.ebreak();
          else if (extra == BUILTIN_FENCE) enc.fence();
          else if (extra == BUILTIN_F64_SQRT || extra == BUILTIN_F32_SQRT) {
            let is64 = (extra == BUILTIN_F64_SQRT) && enc.is64;
            if (a0 >= 0 && dst >= 0) { rvLoadF(enc, savedBytes, a0, RV_FT0, is64); enc.insn(encR(0x53, RV_FT0, 7, RV_FT0, 0, 0x2d if is64 else 0x2c)); rvStoreF(enc, savedBytes, dst, RV_FT0, is64); }
          } else if (extra == BUILTIN_F64_ABS || extra == BUILTIN_F32_ABS) {
            let is64 = (extra == BUILTIN_F64_ABS) && enc.is64;
            if (a0 >= 0 && dst >= 0) { rvLoadF(enc, savedBytes, a0, RV_FT0, is64); enc.insn(encR(0x53, RV_FT0, 2, RV_FT0, RV_FT0, 0x11 if is64 else 0x10)); rvStoreF(enc, savedBytes, dst, RV_FT0, is64); }
          } else if (extra == BUILTIN_F64_MIN || extra == BUILTIN_F32_MIN || extra == BUILTIN_F64_MAX || extra == BUILTIN_F32_MAX) {
            let is64 = (extra == BUILTIN_F64_MIN || extra == BUILTIN_F64_MAX) && enc.is64;
            let f3 = 0 if (extra == BUILTIN_F64_MIN || extra == BUILTIN_F32_MIN) else 1;
            if (ac >= 2 && dst >= 0) { rvLoadF(enc, savedBytes, a0, RV_FT0, is64); rvLoadF(enc, savedBytes, a1, RV_FT1, is64); enc.insn(encR(0x53, RV_FT0, f3, RV_FT0, RV_FT1, 0x15 if is64 else 0x14)); rvStoreF(enc, savedBytes, dst, RV_FT0, is64); }
          } else if (extra == BUILTIN_POPCNT32 || extra == BUILTIN_POPCNT64) {
            if (a0 >= 0 && dst >= 0) {
              let lLoop = enc.newLabel();
              let lDone = enc.newLabel();
              rvLoadVal(enc, ra, savedBytes, a0, RV_T0);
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
              rvStoreVal(enc, ra, savedBytes, dst, RV_T2);
            }
          } else if (extra == BUILTIN_CTZ32 || extra == BUILTIN_CTZ64) {
            if (a0 >= 0 && dst >= 0) {
              let width = 64 if (extra == BUILTIN_CTZ64 && enc.is64) else 32;
              let lLoop = enc.newLabel();
              let lDone = enc.newLabel();
              rvLoadVal(enc, ra, savedBytes, a0, RV_T0);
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
              rvStoreVal(enc, ra, savedBytes, dst, RV_T2);
            }
          } else if (extra == BUILTIN_CLZ32 || extra == BUILTIN_CLZ64) {
            if (a0 >= 0 && dst >= 0) {
              let width = 64 if (extra == BUILTIN_CLZ64 && enc.is64) else 32;
              let lLoop = enc.newLabel();
              let lDone = enc.newLabel();
              rvLoadVal(enc, ra, savedBytes, a0, RV_T0);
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
              rvStoreVal(enc, ra, savedBytes, dst, RV_T2);
            }
          } else if (extra == BUILTIN_ROTL32 || extra == BUILTIN_ROTL64 || extra == BUILTIN_ROTR32 || extra == BUILTIN_ROTR64) {
            if (ac >= 2 && dst >= 0) {
              let is64 = (extra == BUILTIN_ROTL64 || extra == BUILTIN_ROTR64) && enc.is64;
              let isRotl = extra == BUILTIN_ROTL32 || extra == BUILTIN_ROTL64;
              let mask = 63 if is64 else 31;
              let width = 64 if is64 else 32;
              rvLoadVal(enc, ra, savedBytes, a0, RV_T0);
              rvLoadVal(enc, ra, savedBytes, a1, RV_T1);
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
              rvStoreVal(enc, ra, savedBytes, dst, RV_T0);
            }
          }
        }

        ii = fn.instNext[ii];
      }

      let term = fn.blkTermOp[bi];
      if (term == TERM_JMP) {
        let s0 = fn.blkSucc0[bi];
        rvEmitEdgeArgs(enc, fn, ra, savedBytes, fn.blkArg0Start[bi], fn.blkArg0Count[bi], s0);
        if (s0 >= 0 && s0 < fn.blkCount) enc.jalLbl(RV_ZERO, blkLabels[s0]);
      } else if (term == TERM_BR) {
        let cv = fn.blkCondVal[bi];
        let s0 = fn.blkSucc0[bi];
        let s1 = fn.blkSucc1[bi];
        let lThen = enc.newLabel();
        let lElse = enc.newLabel();
        if (cv >= 0) rvLoadVal(enc, ra, savedBytes, cv, RV_T0);
        else enc.mv(RV_T0, RV_ZERO);
        enc.bLbl(1, RV_T0, RV_ZERO, lThen); // bne
        enc.jalLbl(RV_ZERO, lElse);
        enc.bindLabel(lThen);
        rvEmitEdgeArgs(enc, fn, ra, savedBytes, fn.blkArg0Start[bi], fn.blkArg0Count[bi], s0);
        if (s0 >= 0 && s0 < fn.blkCount) enc.jalLbl(RV_ZERO, blkLabels[s0]);
        enc.bindLabel(lElse);
        rvEmitEdgeArgs(enc, fn, ra, savedBytes, fn.blkArg1Start[bi], fn.blkArg1Count[bi], s1);
        if (s1 >= 0 && s1 < fn.blkCount) enc.jalLbl(RV_ZERO, blkLabels[s1]);
      } else if (term == TERM_SWITCH) {
        let cv = fn.blkCondVal[bi];
        let defBlk = fn.blkSucc0[bi];
        let swStart = fn.blkSwitchStart[bi];
        let swCnt = fn.blkSwitchCount[bi];
        if (cv >= 0) rvLoadVal(enc, ra, savedBytes, cv, RV_T0);
        else enc.mv(RV_T0, RV_ZERO);
        let useJtbl = false;
        let minVal: i64 = 0 as i64;
        let maxVal: i64 = 0 as i64;
        let span = 0;
        let cmp64 = enc.is64 && cv >= 0 && rvTyBits(mod, fn.valTy[cv]) > 32;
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
            jtLabels = rvGrowI32(jtLabels, jtCnt, nc);
            jtSpan = rvGrowI32(jtSpan, jtCnt, nc);
            jtEntryStart = rvGrowI32(jtEntryStart, jtCnt, nc);
            jtCap = nc;
          }
          if (jtPoolCnt + span > jtPoolCap) {
            let nc = jtPoolCap * 2;
            while (nc < jtPoolCnt + span) nc = nc * 2;
            jtPool = rvGrowI32(jtPool, jtPoolCnt, nc);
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

          if (!cmp64 && enc.is64) {
            enc.insn(encI(0x13, RV_T0, 1, RV_T0, 32));
            enc.insn(encI(0x13, RV_T0, 5, RV_T0, 32 | 0x400));
          }
          if (minVal != (0 as i64)) {
            if (cmp64) {
              enc.li64(RV_T1, minVal);
              enc.insn(encR(0x33, RV_T0, 0, RV_T0, RV_T1, 0x20));
            } else {
              let min32 = minVal as i32;
              if (min32 > -2048 && min32 <= 2048) {
                enc.insn(encI(0x13, RV_T0, 0, RV_T0, -min32));
              } else {
                enc.li32(RV_T1, min32);
                enc.insn(encR(0x33, RV_T0, 0, RV_T0, RV_T1, 0x20));
              }
            }
          }
          if (!cmp64 && enc.is64) {
            enc.insn(encI(0x13, RV_T0, 1, RV_T0, 32));
            enc.insn(encI(0x13, RV_T0, 5, RV_T0, 32));
          }
          enc.li32(RV_T1, span - 1);
          enc.bLbl(6, RV_T1, RV_T0, blkLabels[defBlk]); // bltu (span-1), idx, default
          enc.auipcAddiLbl(RV_T1, jtLbl);
          enc.insn(encI(0x13, RV_T2, 1, RV_T0, 2)); // slli t2, t0, 2
          enc.insn(encR(0x33, RV_T2, 0, RV_T1, RV_T2, 0x00)); // add t2, t1, t2
          enc.insn(encI(0x03, RV_T2, 2, RV_T2, 0)); // lw t2, 0(t2) (sign-extends on RV64)
          enc.insn(encR(0x33, RV_T1, 0, RV_T1, RV_T2, 0x00)); // add t1, t1, t2
          enc.jalr(RV_ZERO, RV_T1, 0);
        } else {
          for (let si = 0; si < swCnt; si += 1) {
            enc.li64(RV_T1, fn.switchVals[swStart + si]);
            let tb = fn.switchTargets[swStart + si];
            if (tb >= 0 && tb < fn.blkCount) enc.bLbl(0, RV_T0, RV_T1, blkLabels[tb]);
          }
          if (defBlk >= 0 && defBlk < fn.blkCount) enc.jalLbl(RV_ZERO, blkLabels[defBlk]);
        }
      } else if (term == TERM_RET) {
        let rv = fn.blkRetVal[bi];
        if (rv >= 0 && fn.retTy != MIR_TY_VOID) {
          if (rvTyIsFloat(mod, fn.retTy)) rvLoadF(enc, savedBytes, rv, RV_FA0, rvTyIsF64(mod, fn.retTy) && enc.is64);
          else rvLoadVal(enc, ra, savedBytes, rv, RV_A0);
        }
        enc.addi(RV_SP, RV_SP, frameSize);
        for (let si = totalSaved - 1; si >= 0; si -= 1) {
          enc.ldWord(saveList[si], RV_SP, savedBytes - (si + 1) * wordBytes);
        }
        enc.addi(RV_SP, RV_SP, savedBytes);
        enc.ret();
      } else if (term == TERM_UNREACHABLE) {
        enc.ebreak();
      }
    }

    // Emit 4-byte aligned PC-relative jump tables (signed 32-bit offsets from table base)
    for (let j = 0; j < jtCnt; j += 1) {
      while ((enc.pos() & 3) != 0) enc.insn(0x00000013);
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

function rvEmitCore(mod: MirModule, is64: bool): ByteBuffer {
  let enc = new RvEnc(8192, is64);
  let rodata = new ByteBuffer(256);
  let data = new ByteBuffer(256);
  let smBuilder: StackMapBuilder? = new StackMapBuilder() if (is64 && isNativeGcMode()) else null;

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
      rvEmitFunc(enc, mod, fn, fnLabels, strOffsets, memLbl, smBuilder);
      fnSizes[fi] = enc.pos() - fnOffs[fi];
    }

    if (!is64) {
      while ((enc.pos() & 7) != 0) enc.insn(0x00000013); // nop
      enc.bindLabel(memLbl);
      for (let i = 0; i < 4; i += 1) enc.insn(0);
    }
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
      // Point s1 (__ms_mem) at the page-aligned RW PT_LOAD segment (.data + .bss, >= 64 KiB writable).
      enc.patchAuipcAddiLbl(memLbl, textVa, dataVa);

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
      let snStackmap = 0;
      if (hasStackMap) {
        snStackmap = shstr.len as i32; shstr.writeString(".ms_stackmap" as u8*); shstr.writeByte(0);
      }
      let rwMem = alignUpI64(data.len as i64, 16 as i64) + bssSize;
      let smOff = alignUpI64(dataOff + (data.len as i64), ELF64_PAGE_SIZE);
      let smVa = alignUpI64(dataVa + rwMem, ELF64_PAGE_SIZE);

      let symtab = new ByteBuffer(256);
      // STN_UNDEF
      rvW32(symtab, 0); symtab.writeByte(0); symtab.writeByte(0); rvW16(symtab, 0); rvW64(symtab, 0 as i64); rvW64(symtab, 0 as i64);
      rvW32(symtab, nmStart); symtab.writeByte(0x12); symtab.writeByte(0); rvW16(symtab, 1); rvW64(symtab, textVa); rvW64(symtab, 20 as i64);
      for (let fi = 0; fi < mod.fnCount; fi += 1) {
        let fn = mod.getFunc(fi);
        if (fn.linkage == LINK_IMPORT) continue;
        let nm = strtab.len as i32;
        if (fn.namePtr != 0 && fn.nameLen > 0) strtab.writeBytes(fn.namePtr as u8*, fn.nameLen as isize);
        strtab.writeByte(0);
        rvW32(symtab, nm); symtab.writeByte((0x10 if fn.linkage == LINK_EXPORT else 0x00) | 2); symtab.writeByte(0);
        rvW16(symtab, 1); rvW64(symtab, textVa + (fnOffs[fi] as i64)); rvW64(symtab, fnSizes[fi] as i64);
      }
      if (hasStackMap) {
        let nmSmStart = strtab.len as i32; strtab.writeString("__ms_stackmap_start" as u8*); strtab.writeByte(0);
        let nmSmCount = strtab.len as i32; strtab.writeString("__ms_stackmap_count" as u8*); strtab.writeByte(0);
        rvW32(symtab, nmSmStart); symtab.writeByte(0x11); symtab.writeByte(0); rvW16(symtab, 8); rvW64(symtab, smVa); rvW64(symtab, smLen);
        rvW32(symtab, nmSmCount); symtab.writeByte(0x11); symtab.writeByte(0); rvW16(symtab, SHN_ABS); rvW64(symtab, smCount as i64); rvW64(symtab, 0 as i64);
      }

      let phNum = 3 if hasStackMap else 2;
      let shNum = 9 if hasStackMap else 8;
      let outCap = ((smOff + smLen + (2048 as i64)) if hasStackMap else (dataOff + (data.len as i64) + (2048 as i64))) as isize;
      let out = new ByteBuffer(outCap);
      for (let i = 0; i < 64; i += 1) out.writeByte(0);
      // Phdr 0 (RX), Phdr 1 (RW), optional Phdr 2 (R .ms_stackmap)
      rvW32(out, 1); rvW32(out, 5); rvW64(out, 0 as i64); rvW64(out, RV64_BASE_VADDR); rvW64(out, RV64_BASE_VADDR);
      rvW64(out, rxSize); rvW64(out, rxSize); rvW64(out, ELF64_PAGE_SIZE);
      rvW32(out, 1); rvW32(out, 6); rvW64(out, dataOff); rvW64(out, dataVa); rvW64(out, dataVa);
      rvW64(out, data.len as i64); rvW64(out, rwMem); rvW64(out, ELF64_PAGE_SIZE);
      if (hasStackMap) {
        rvW32(out, 1); rvW32(out, 4); rvW64(out, smOff); rvW64(out, smVa); rvW64(out, smVa);
        rvW64(out, smLen); rvW64(out, smLen); rvW64(out, ELF64_PAGE_SIZE);
      }

      while ((out.len as i64) < textOff) out.writeByte(0);
      if (text.len > 0) out.writeBytes(text.data, text.len);
      while ((out.len as i64) < roOff) out.writeByte(0);
      if (rodata.len > 0) out.writeBytes(rodata.data, rodata.len);
      while ((out.len as i64) < dataOff) out.writeByte(0);
      if (data.len > 0) out.writeBytes(data.data, data.len);
      if (hasStackMap) {
        while ((out.len as i64) < smOff) out.writeByte(0);
        out.writeBytes(smData, smLen as isize);
      }
      rvPad(out, 8); let symOff = out.len as i64; out.writeBytes(symtab.data, symtab.len);
      let strOff = out.len as i64; out.writeBytes(strtab.data, strtab.len);
      let shstrOff = out.len as i64; out.writeBytes(shstr.data, shstr.len);
      rvPad(out, 8); let shoff = out.len as i64;

      // Section headers (8 or 9 with .ms_stackmap)
      rvW32(out, 0); rvW32(out, 0); rvW64(out, 0 as i64); rvW64(out, 0 as i64); rvW64(out, 0 as i64); rvW64(out, 0 as i64); rvW32(out, 0); rvW32(out, 0); rvW64(out, 0 as i64); rvW64(out, 0 as i64);
      rvW32(out, snText); rvW32(out, 1); rvW64(out, 6 as i64); rvW64(out, textVa); rvW64(out, textOff); rvW64(out, text.len as i64); rvW32(out, 0); rvW32(out, 0); rvW64(out, 4 as i64); rvW64(out, 0 as i64);
      rvW32(out, snRodata); rvW32(out, 1); rvW64(out, 2 as i64); rvW64(out, roVa); rvW64(out, roOff); rvW64(out, rodata.len as i64); rvW32(out, 0); rvW32(out, 0); rvW64(out, 8 as i64); rvW64(out, 0 as i64);
      rvW32(out, snData); rvW32(out, 1); rvW64(out, 3 as i64); rvW64(out, dataVa); rvW64(out, dataOff); rvW64(out, data.len as i64); rvW32(out, 0); rvW32(out, 0); rvW64(out, 8 as i64); rvW64(out, 0 as i64);
      rvW32(out, snBss); rvW32(out, 8); rvW64(out, 3 as i64); rvW64(out, bssVa); rvW64(out, dataOff + (data.len as i64)); rvW64(out, bssSize); rvW32(out, 0); rvW32(out, 0); rvW64(out, 8 as i64); rvW64(out, 0 as i64);
      rvW32(out, snSym); rvW32(out, 2); rvW64(out, 0 as i64); rvW64(out, 0 as i64); rvW64(out, symOff); rvW64(out, symtab.len as i64); rvW32(out, 6); rvW32(out, 1); rvW64(out, 8 as i64); rvW64(out, 24 as i64);
      rvW32(out, snStr); rvW32(out, 3); rvW64(out, 0 as i64); rvW64(out, 0 as i64); rvW64(out, strOff); rvW64(out, strtab.len as i64); rvW32(out, 0); rvW32(out, 0); rvW64(out, 1 as i64); rvW64(out, 0 as i64);
      rvW32(out, snShstr); rvW32(out, 3); rvW64(out, 0 as i64); rvW64(out, 0 as i64); rvW64(out, shstrOff); rvW64(out, shstr.len as i64); rvW32(out, 0); rvW32(out, 0); rvW64(out, 1 as i64); rvW64(out, 0 as i64);
      if (hasStackMap) {
        rvW32(out, snStackmap); rvW32(out, 1); rvW64(out, 2 as i64); rvW64(out, smVa); rvW64(out, smOff); rvW64(out, smLen); rvW32(out, 0); rvW32(out, 0); rvW64(out, 8 as i64); rvW64(out, STACKMAP_ENTRY_SIZE as i64);
      }

      let hdr = new ByteBuffer(64);
      hdr.writeByte(0x7f); hdr.writeByte(69); hdr.writeByte(76); hdr.writeByte(70);
      hdr.writeByte(2); hdr.writeByte(1); hdr.writeByte(1); hdr.writeByte(0);
      for (let i = 0; i < 8; i += 1) hdr.writeByte(0);
      rvW16(hdr, 2); rvW16(hdr, EM_RISCV); rvW32(hdr, 1);
      rvW64(hdr, textVa); rvW64(hdr, 64 as i64); rvW64(hdr, shoff);
      rvW32(hdr, EF_RISCV_FLOAT_ABI_DOUBLE);
      rvW16(hdr, 64); rvW16(hdr, 56); rvW16(hdr, phNum);
      rvW16(hdr, 64); rvW16(hdr, shNum); rvW16(hdr, 7);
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

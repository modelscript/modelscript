// SPDX-License-Identifier: AGPL-3.0-or-later
// Post-codegen x86-64 binary translation validator.
// Decodes the x86-64 subset emitted by x64-enc.ms / x64-mir.ms, lifts both
// MIR functions and machine code into a shared hash-consed symbolic DAG, and
// checks algebraic/semantic equivalence for return values and acyclic control flow.
// Stage-0 compatible (zero generics, zero closures, strict unsafe blocks).
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { MirFunc, MirModule } from "../ir/mir";
import {
  CAST_BITCAST,
  CAST_FPEXT,
  CAST_FPTOSI,
  CAST_FPTOUI,
  CAST_FPTRUNC,
  CAST_INTTOPTR,
  CAST_PTRTOINT,
  CAST_SEXT,
  CAST_SITOFP,
  CAST_TRUNC,
  CAST_UITOFP,
  CAST_ZEXT,
  LINK_EXTERN_C,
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
  MIR_OP_BITNOT,
  MIR_OP_CAST,
  MIR_OP_CONST_BOOL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_CONST_NULL,
  MIR_OP_COPY,
  MIR_OP_FADD,
  MIR_OP_FCMP,
  MIR_OP_FDIV,
  MIR_OP_FMA,
  MIR_OP_FMUL,
  MIR_OP_FNEG,
  MIR_OP_FSUB,
  MIR_OP_GHOST_ASSERT,
  MIR_OP_ICMP,
  MIR_OP_LINEAR_CONSUME,
  MIR_OP_LINEAR_MAKE,
  MIR_OP_LNOT,
  MIR_OP_LSHR,
  MIR_OP_MUL,
  MIR_OP_NEG,
  MIR_OP_NOP,
  MIR_OP_OR,
  MIR_OP_PROVED_GUARD,
  MIR_OP_SDIV,
  MIR_OP_SELECT,
  MIR_OP_SELECT_CT,
  MIR_OP_SHL,
  MIR_OP_SREM,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_SUB,
  MIR_OP_UDIV,
  MIR_OP_UREM,
  MIR_OP_XOR,
  MIR_TY_BOOL,
  MIR_TY_F32,
  MIR_TY_F64,
  MIR_TY_INT,
  MIR_TY_PTR,
  MIR_TY_VEC,
  MIR_TY_VOID,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
  TERM_UNREACHABLE,
  TY_MIR_VOID,
} from "../ir/mir-types";

// ─── Shared Validation Result Status & Class (imported by wasm-validate.ms) ──
export const CODEGEN_VAL_PROVED: i32 = 1;
export const CODEGEN_VAL_UNVALIDATED: i32 = 0;
export const CODEGEN_VAL_MISMATCH: i32 = -1;

export class CodegenValResult {
  status: i32;
  faultOffset: i32;
  funcsChecked: i32;
  funcsProved: i32;
  funcsUnvalidated: i32;
  funcsMismatch: i32;
  reason: u8*;

  constructor(status: i32, faultOffset: i32, reason: u8*) {
    this.status = status;
    this.faultOffset = faultOffset;
    this.funcsChecked = 0;
    this.funcsProved = 0;
    this.funcsUnvalidated = 0;
    this.funcsMismatch = 0;
    this.reason = reason;
  }
}

// ─── Shared Symbolic Expression Arena (reused by wasm-validate.ms) ───────────
export const SE_UNDEF: i32 = 0;
export const SE_CONST_I64: i32 = 1;
export const SE_CONST_F64: i32 = 2;
export const SE_PARAM: i32 = 3;
export const SE_BIN: i32 = 4;
export const SE_UN: i32 = 5;
export const SE_SELECT: i32 = 6;

// Binary symbolic opcodes
export const SOP_ADD: i32 = 1;
export const SOP_SUB: i32 = 2;
export const SOP_MUL: i32 = 3;
export const SOP_SDIV: i32 = 4;
export const SOP_UDIV: i32 = 5;
export const SOP_SREM: i32 = 6;
export const SOP_UREM: i32 = 7;
export const SOP_AND: i32 = 8;
export const SOP_OR: i32 = 9;
export const SOP_XOR: i32 = 10;
export const SOP_SHL: i32 = 11;
export const SOP_ASHR: i32 = 12;
export const SOP_LSHR: i32 = 13;

export const SOP_FADD: i32 = 20;
export const SOP_FSUB: i32 = 21;
export const SOP_FMUL: i32 = 22;
export const SOP_FDIV: i32 = 23;
export const SOP_FMIN: i32 = 24;
export const SOP_FMAX: i32 = 25;

export const SOP_VADD_F32: i32 = 30;
export const SOP_VSUB_F32: i32 = 31;
export const SOP_VMUL_F32: i32 = 32;
export const SOP_VDIV_F32: i32 = 33;
export const SOP_VADD_F64: i32 = 34;
export const SOP_VSUB_F64: i32 = 35;
export const SOP_VMUL_F64: i32 = 36;
export const SOP_VDIV_F64: i32 = 37;

export const SOP_ICMP_EQ: i32 = 40;
export const SOP_ICMP_NE: i32 = 41;
export const SOP_ICMP_SLT: i32 = 42;
export const SOP_ICMP_SLE: i32 = 43;
export const SOP_ICMP_SGT: i32 = 44;
export const SOP_ICMP_SGE: i32 = 45;
export const SOP_ICMP_ULT: i32 = 46;
export const SOP_ICMP_ULE: i32 = 47;
export const SOP_ICMP_UGT: i32 = 48;
export const SOP_ICMP_UGE: i32 = 49;

export const SOP_FCMP_EQ: i32 = 50;
export const SOP_FCMP_NE: i32 = 51;
export const SOP_FCMP_LT: i32 = 52;
export const SOP_FCMP_LE: i32 = 53;
export const SOP_FCMP_GT: i32 = 54;
export const SOP_FCMP_GE: i32 = 55;

// Unary symbolic opcodes
export const SOP_NEG: i32 = 70;
export const SOP_BITNOT: i32 = 71;
export const SOP_LNOT: i32 = 72;
export const SOP_FNEG: i32 = 73;
export const SOP_FSQRT: i32 = 74;
export const SOP_SEXT8: i32 = 80;
export const SOP_SEXT16: i32 = 81;
export const SOP_SEXT32: i32 = 82;
export const SOP_ZEXT1: i32 = 83;
export const SOP_ZEXT8: i32 = 84;
export const SOP_ZEXT16: i32 = 85;
export const SOP_ZEXT32: i32 = 86;
export const SOP_TRUNC1: i32 = 87;
export const SOP_TRUNC8: i32 = 88;
export const SOP_TRUNC16: i32 = 89;
export const SOP_TRUNC32: i32 = 90;
export const SOP_SITOFP: i32 = 91;
export const SOP_UITOFP: i32 = 92;
export const SOP_FPTOSI: i32 = 93;
export const SOP_FPTOUI: i32 = 94;
export const SOP_FPEXT: i32 = 95;
export const SOP_FPTRUNC: i32 = 96;
export const SOP_BITCAST_I2F: i32 = 97;
export const SOP_BITCAST_F2I: i32 = 98;
export const SOP_FABS: i32 = 99;
export const SOP_FFLOOR: i32 = 100;
export const SOP_FCEIL: i32 = 101;
export const SOP_FTRUNC: i32 = 102;
export const SOP_FNEAREST: i32 = 103;

function svGrowI32(oldPtr: i32*, oldCnt: i32, newCap: i32): i32* {
  unsafe {
    let np = alloc((newCap as usize) * 4) as i32*;
    if (oldCnt > 0 && (oldPtr as usize) != 0) {
      copyBytes(np as usize, oldPtr as usize, (oldCnt as usize) * 4);
    }
    return np;
  }
}

function svGrowI64(oldPtr: i64*, oldCnt: i32, newCap: i32): i64* {
  unsafe {
    let np = alloc((newCap as usize) * 8) as i64*;
    if (oldCnt > 0 && (oldPtr as usize) != 0) {
      copyBytes(np as usize, oldPtr as usize, (oldCnt as usize) * 8);
    }
    return np;
  }
}

function svMaskBits(v: i64, bits: i32): i64 {
  if (bits == 1) return v & (1 as i64);
  if (bits == 8) return v & (0xff as i64);
  if (bits == 16) return v & (0xffff as i64);
  if (bits <= 32) return v & (0xffffffff as i64);
  return v;
}

function svSignExtend(v: i64, bits: i32): i64 {
  if (bits == 1) return (v << (63 as i64)) >> (63 as i64);
  if (bits == 8) return (v << (56 as i64)) >> (56 as i64);
  if (bits == 16) return (v << (48 as i64)) >> (48 as i64);
  if (bits <= 32) return (v << (32 as i64)) >> (32 as i64);
  return v;
}

function svAllOnes(bits: i32): i64 {
  if (bits == 1) return 1 as i64;
  if (bits == 8) return 0xff as i64;
  if (bits == 16) return 0xffff as i64;
  if (bits <= 32) return 0xffffffff as i64;
  return -1 as i64;
}

function svIsPow2Shift(v: i64, bits: i32): i32 {
  let mv = svMaskBits(v, bits);
  if (mv <= (0 as i64)) return -1;
  if ((mv & (mv - (1 as i64))) != (0 as i64)) return -1;
  let lim = 64 if bits >= 64 else 32;
  for (let k = 0; k < lim; k += 1) {
    if (mv == ((1 as i64) << (k as i64))) return k;
  }
  return -1;
}

function svIsCommutative(op: i32): bool {
  return (
    op == SOP_ADD || op == SOP_MUL || op == SOP_AND || op == SOP_OR || op == SOP_XOR ||
    op == SOP_FADD || op == SOP_FMUL || op == SOP_FMIN || op == SOP_FMAX ||
    op == SOP_VADD_F32 || op == SOP_VMUL_F32 || op == SOP_VADD_F64 || op == SOP_VMUL_F64 ||
    op == SOP_ICMP_EQ || op == SOP_ICMP_NE || op == SOP_FCMP_EQ || op == SOP_FCMP_NE
  );
}

function svIsCmpOp(op: i32): bool {
  return op >= SOP_ICMP_EQ && op <= SOP_FCMP_GE;
}

function svNegateCmp(op: i32): i32 {
  switch (op) {
    case SOP_ICMP_EQ: return SOP_ICMP_NE;
    case SOP_ICMP_NE: return SOP_ICMP_EQ;
    case SOP_ICMP_SLT: return SOP_ICMP_SGE;
    case SOP_ICMP_SLE: return SOP_ICMP_SGT;
    case SOP_ICMP_SGT: return SOP_ICMP_SLE;
    case SOP_ICMP_SGE: return SOP_ICMP_SLT;
    case SOP_ICMP_ULT: return SOP_ICMP_UGE;
    case SOP_ICMP_ULE: return SOP_ICMP_UGT;
    case SOP_ICMP_UGT: return SOP_ICMP_ULE;
    case SOP_ICMP_UGE: return SOP_ICMP_ULT;
    default: return -1;
  }
}

function svSwapCmp(op: i32): i32 {
  switch (op) {
    case SOP_ICMP_EQ: return SOP_ICMP_EQ;
    case SOP_ICMP_NE: return SOP_ICMP_NE;
    case SOP_ICMP_SLT: return SOP_ICMP_SGT;
    case SOP_ICMP_SLE: return SOP_ICMP_SGE;
    case SOP_ICMP_SGT: return SOP_ICMP_SLT;
    case SOP_ICMP_SGE: return SOP_ICMP_SLE;
    case SOP_ICMP_ULT: return SOP_ICMP_UGT;
    case SOP_ICMP_ULE: return SOP_ICMP_UGE;
    case SOP_ICMP_UGT: return SOP_ICMP_ULT;
    case SOP_ICMP_UGE: return SOP_ICMP_ULE;
    case SOP_FCMP_EQ: return SOP_FCMP_EQ;
    case SOP_FCMP_NE: return SOP_FCMP_NE;
    case SOP_FCMP_LT: return SOP_FCMP_GT;
    case SOP_FCMP_LE: return SOP_FCMP_GE;
    case SOP_FCMP_GT: return SOP_FCMP_LT;
    case SOP_FCMP_GE: return SOP_FCMP_LE;
    default: return -1;
  }
}

function svIsFlippedCmp(op: i32): bool {
  return (
    op == SOP_ICMP_NE || op == SOP_ICMP_SLE || op == SOP_ICMP_SGE ||
    op == SOP_ICMP_ULE || op == SOP_ICMP_UGE
  );
}

export function svMirCcToSop(cc: i32, isFloat: bool): i32 {
  if (isFloat) {
    switch (cc) {
      case MIR_CC_EQ: return SOP_FCMP_EQ;
      case MIR_CC_NE: return SOP_FCMP_NE;
      case MIR_CC_SLT:
      case MIR_CC_ULT: return SOP_FCMP_LT;
      case MIR_CC_SLE:
      case MIR_CC_ULE: return SOP_FCMP_LE;
      case MIR_CC_SGT:
      case MIR_CC_UGT: return SOP_FCMP_GT;
      default: return SOP_FCMP_GE;
    }
  }
  switch (cc) {
    case MIR_CC_EQ: return SOP_ICMP_EQ;
    case MIR_CC_NE: return SOP_ICMP_NE;
    case MIR_CC_SLT: return SOP_ICMP_SLT;
    case MIR_CC_SLE: return SOP_ICMP_SLE;
    case MIR_CC_SGT: return SOP_ICMP_SGT;
    case MIR_CC_SGE: return SOP_ICMP_SGE;
    case MIR_CC_ULT: return SOP_ICMP_ULT;
    case MIR_CC_ULE: return SOP_ICMP_ULE;
    case MIR_CC_UGT: return SOP_ICMP_UGT;
    default: return SOP_ICMP_UGE;
  }
}

let gSvBitBuf: usize = 0;

function svBitScratch(): usize {
  if (gSvBitBuf == 0) gSvBitBuf = alloc(8);
  return gSvBitBuf;
}

function svF64BitsToF32Bits(f64Bits: i64): i64 {
  unsafe {
    let p = svBitScratch();
    (p as i64*)[0] = f64Bits;
    let d = (p as f64*)[0];
    let f = d as f32;
    (p as f32*)[0] = f;
    let u = (p as u32*)[0];
    return (u as u64) as i64;
  }
}

function svF32BitsToF64Bits(f32Bits: i64): i64 {
  unsafe {
    let p = svBitScratch();
    (p as u32*)[0] = (f32Bits & (0xffffffff as i64)) as u32;
    let f = (p as f32*)[0];
    let d = f as f64;
    (p as f64*)[0] = d;
    return (p as i64*)[0];
  }
}

function svBitsFromF64(v: f64): i64 {
  unsafe {
    let p = svBitScratch();
    (p as f64*)[0] = v;
    return (p as i64*)[0];
  }
}

export class SymValArena {
  kind: i32*;
  op: i32*;
  bits: i32*;
  a: i32*;
  b: i32*;
  c: i32*;
  imm: i64*;
  count: i32;
  cap: i32;

  constructor() {
    this.cap = 256;
    this.count = 0;
    unsafe {
      this.kind = alloc(256 * 4) as i32*;
      this.op = alloc(256 * 4) as i32*;
      this.bits = alloc(256 * 4) as i32*;
      this.a = alloc(256 * 4) as i32*;
      this.b = alloc(256 * 4) as i32*;
      this.c = alloc(256 * 4) as i32*;
      this.imm = alloc(256 * 8) as i64*;
    }
    // ID 0 is always SE_UNDEF.
    this.internRaw(SE_UNDEF, 0, 0, -1, -1, -1, 0 as i64);
  }

  private ensureCap(need: i32): void {
    if (need <= this.cap) return;
    let nc = this.cap * 2;
    while (nc < need) nc = nc * 2;
    this.kind = svGrowI32(this.kind, this.count, nc);
    this.op = svGrowI32(this.op, this.count, nc);
    this.bits = svGrowI32(this.bits, this.count, nc);
    this.a = svGrowI32(this.a, this.count, nc);
    this.b = svGrowI32(this.b, this.count, nc);
    this.c = svGrowI32(this.c, this.count, nc);
    this.imm = svGrowI64(this.imm, this.count, nc);
    this.cap = nc;
  }

  private internRaw(k: i32, op: i32, bits: i32, a: i32, b: i32, c: i32, imm: i64): i32 {
    for (let i = 0; i < this.count; i += 1) {
      unsafe {
        if (
          this.kind[i] == k &&
          this.op[i] == op &&
          this.bits[i] == bits &&
          this.a[i] == a &&
          this.b[i] == b &&
          this.c[i] == c &&
          this.imm[i] == imm
        ) {
          return i;
        }
      }
    }
    let id = this.count;
    this.ensureCap(id + 1);
    unsafe {
      this.kind[id] = k;
      this.op[id] = op;
      this.bits[id] = bits;
      this.a[id] = a;
      this.b[id] = b;
      this.c[id] = c;
      this.imm[id] = imm;
    }
    this.count = id + 1;
    return id;
  }

  undef(): i32 { return 0; }

  mkConstI(v: i64, bits: i32): i32 {
    let bw = 64 if bits >= 64 else (32 if bits > 16 else (16 if bits > 8 else (8 if bits > 1 else 1)));
    let mv = svMaskBits(v, bw);
    return this.internRaw(SE_CONST_I64, 0, bw, -1, -1, -1, mv);
  }

  mkConstF(rawBits: i64, bits: i32): i32 {
    let bw = 32 if bits == 32 else 64;
    let mb = (rawBits & (0xffffffff as i64)) if bw == 32 else rawBits;
    return this.internRaw(SE_CONST_F64, 0, bw, -1, -1, -1, mb);
  }

  mkParam(idx: i32, bits: i32, isFloat: bool): i32 {
    let kindTag = 1 if isFloat else 0;
    return this.internRaw(SE_PARAM, kindTag, bits, idx, -1, -1, idx as i64);
  }

  isUndef(id: i32): bool {
    if (id <= 0 || id >= this.count) return true;
    unsafe { return this.kind[id] == SE_UNDEF; }
  }

  isConstI(id: i32): bool {
    if (id <= 0 || id >= this.count) return false;
    unsafe { return this.kind[id] == SE_CONST_I64; }
  }

  getConstI(id: i32): i64 {
    unsafe { return this.imm[id]; }
  }

  mkUn(op: i32, a: i32, bits: i32): i32 {
    if (this.isUndef(a)) return 0;
    unsafe {
      let ak = this.kind[a];
      let aop = this.op[a];
      let abits = this.bits[a];
      let aa = this.a[a];
      let aimm = this.imm[a];

      if (op == SOP_NEG) {
        return this.mkBin(SOP_SUB, this.mkConstI(0 as i64, bits), a, bits);
      }
      if (op == SOP_BITNOT) {
        return this.mkBin(SOP_XOR, a, this.mkConstI(svAllOnes(bits), bits), bits);
      }
      if (op == SOP_LNOT) {
        return this.mkBin(SOP_ICMP_EQ, a, this.mkConstI(0 as i64, 32), 1);
      }
      if (op == SOP_ZEXT8 || op == SOP_ZEXT16 || op == SOP_ZEXT1) {
        if (ak == SE_BIN && svIsCmpOp(aop)) return a;
        if (ak == SE_CONST_I64) {
          let srcW = 1 if op == SOP_ZEXT1 else (8 if op == SOP_ZEXT8 else 16);
          return this.mkConstI(svMaskBits(aimm, srcW), bits);
        }
        if (op == SOP_ZEXT1 && ak == SE_PARAM && abits == 1) return a;
      }
      if (op == SOP_ZEXT32) {
        if (ak == SE_CONST_I64) return this.mkConstI(aimm & (0xffffffff as i64), 64);
        if (ak == SE_BIN && svIsCmpOp(aop)) return a;
      }
      if (op == SOP_SEXT32) {
        if (ak == SE_CONST_I64) return this.mkConstI(svSignExtend(aimm, 32), 64);
      }
      if (op == SOP_SEXT16) {
        if (ak == SE_CONST_I64) return this.mkConstI(svSignExtend(aimm, 16), bits);
      }
      if (op == SOP_SEXT8) {
        if (ak == SE_CONST_I64) return this.mkConstI(svSignExtend(aimm, 8), bits);
      }
      if (op == SOP_TRUNC32) {
        if (ak == SE_CONST_I64) return this.mkConstI(aimm & (0xffffffff as i64), 32);
        if (abits == 32 && (ak == SE_PARAM || ak == SE_BIN || ak == SE_UN)) return a;
      }
      if (op == SOP_TRUNC16) {
        if (ak == SE_CONST_I64) return this.mkConstI(aimm & (0xffff as i64), 16);
      }
      if (op == SOP_TRUNC8) {
        if (ak == SE_CONST_I64) return this.mkConstI(aimm & (0xff as i64), 8);
      }
      if (op == SOP_TRUNC1) {
        if (ak == SE_CONST_I64) return this.mkConstI(aimm & (1 as i64), 1);
        if (ak == SE_BIN && svIsCmpOp(aop)) return a;
      }
      if (op == SOP_BITCAST_I2F) {
        if (ak == SE_CONST_I64) return this.mkConstF(aimm, bits);
        if (ak == SE_UN && aop == SOP_BITCAST_F2I && abits == bits) return aa;
      }
      if (op == SOP_BITCAST_F2I) {
        if (ak == SE_CONST_F64) return this.mkConstI(aimm, bits);
        if (ak == SE_UN && aop == SOP_BITCAST_I2F && abits == bits) return aa;
      }
      if (op == SOP_FPTRUNC && bits == 32) {
        if (ak == SE_CONST_F64 && abits == 64) {
          return this.mkConstF(svF64BitsToF32Bits(aimm), 32);
        }
      }
      if (op == SOP_FPEXT && bits == 64) {
        if (ak == SE_CONST_F64 && abits == 32) {
          return this.mkConstF(svF32BitsToF64Bits(aimm), 64);
        }
      }
      if (op == SOP_FNEG) {
        if (ak == SE_UN && aop == SOP_FNEG) return aa;
      }
      return this.internRaw(SE_UN, op, bits, a, -1, -1, 0 as i64);
    }
  }

  mkBin(op: i32, lhs: i32, rhs: i32, bits: i32): i32 {
    if (this.isUndef(lhs) || this.isUndef(rhs)) return 0;
    unsafe {
      let a = lhs;
      let b = rhs;
      // For 32-bit ops, upper 32 bits of operands are ignored so SEXT32/ZEXT32/TRUNC32 are no-ops.
      if (bits == 32 && ((op >= SOP_ADD && op <= SOP_LSHR) || (op >= SOP_ICMP_EQ && op <= SOP_ICMP_UGE))) {
        while (this.kind[a] == SE_UN && (this.op[a] == SOP_SEXT32 || this.op[a] == SOP_ZEXT32 || this.op[a] == SOP_TRUNC32)) {
          a = this.a[a];
        }
        while (this.kind[b] == SE_UN && (this.op[b] == SOP_SEXT32 || this.op[b] == SOP_ZEXT32 || this.op[b] == SOP_TRUNC32)) {
          b = this.a[b];
        }
      }
      let ak = this.kind[a];
      let bk = this.kind[b];
      let aImm = this.imm[a];
      let bImm = this.imm[b];

      // Float negation pattern emitted by x64-mir.ms: XOR(bitcast_f2i(x), signbit)
      if (op == SOP_XOR && bk == SE_CONST_I64 && ak == SE_UN && this.op[a] == SOP_BITCAST_F2I) {
        let sign32 = 0x80000000 as i64;
        let sign64 = (-9223372036854775807 as i64) - (1 as i64);
        if (bits == 32 && svMaskBits(bImm, 32) == sign32) {
          return this.mkUn(SOP_BITCAST_F2I, this.mkUn(SOP_FNEG, this.a[a], 32), 32);
        }
        if (bits == 64 && bImm == sign64) {
          return this.mkUn(SOP_BITCAST_F2I, this.mkUn(SOP_FNEG, this.a[a], 64), 64);
        }
      }
      if (op == SOP_XOR && ak == SE_CONST_I64 && bk == SE_UN && this.op[b] == SOP_BITCAST_F2I) {
        return this.mkBin(SOP_XOR, b, a, bits);
      }

      // Constant folding for integer ops
      if (ak == SE_CONST_I64 && bk == SE_CONST_I64 && op >= SOP_ADD && op <= SOP_LSHR) {
        let av = svMaskBits(aImm, bits);
        let bv = svMaskBits(bImm, bits);
        let shMask = (63 if bits >= 64 else 31) as i64;
        if (op == SOP_ADD) return this.mkConstI(av + bv, bits);
        if (op == SOP_SUB) return this.mkConstI(av - bv, bits);
        if (op == SOP_MUL) return this.mkConstI(av * bv, bits);
        if (op == SOP_AND) return this.mkConstI(av & bv, bits);
        if (op == SOP_OR) return this.mkConstI(av | bv, bits);
        if (op == SOP_XOR) return this.mkConstI(av ^ bv, bits);
        if (op == SOP_SHL) return this.mkConstI(av << (bv & shMask), bits);
        if (op == SOP_LSHR) {
          if (bits <= 32) return this.mkConstI(((av as u32) >> ((bv & shMask) as u32)) as i64, bits);
          return this.mkConstI(((av as u64) >> ((bv & shMask) as u64)) as i64, 64);
        }
        if (op == SOP_ASHR) {
          let sa = svSignExtend(av, bits);
          return this.mkConstI(sa >> (bv & shMask), bits);
        }
        if (op == SOP_SDIV && bv != (0 as i64)) {
          let sa = svSignExtend(av, bits);
          let sb = svSignExtend(bv, bits);
          if (!(bits <= 32 && sa == (-2147483648 as i64) && sb == (-1 as i64)) &&
              !(bits >= 64 && sa == ((-9223372036854775807 as i64) - (1 as i64)) && sb == (-1 as i64))) {
            return this.mkConstI(sa / sb, bits);
          }
        }
        if (op == SOP_SREM && bv != (0 as i64)) {
          let sa = svSignExtend(av, bits);
          let sb = svSignExtend(bv, bits);
          if (bits <= 32 && sa == (-2147483648 as i64) && sb == (-1 as i64)) return this.mkConstI(0 as i64, bits);
          if (bits >= 64 && sa == ((-9223372036854775807 as i64) - (1 as i64)) && sb == (-1 as i64)) return this.mkConstI(0 as i64, 64);
          return this.mkConstI(sa % sb, bits);
        }
        if (op == SOP_UDIV && bv != (0 as i64)) {
          if (bits <= 32) return this.mkConstI(((av as u32) / (bv as u32)) as i64, bits);
          return this.mkConstI(((av as u64) / (bv as u64)) as i64, 64);
        }
        if (op == SOP_UREM && bv != (0 as i64)) {
          if (bits <= 32) return this.mkConstI(((av as u32) % (bv as u32)) as i64, bits);
          return this.mkConstI(((av as u64) % (bv as u64)) as i64, 64);
        }
      }

      // Canonicalize SUB(x, const) -> ADD(x, -const) (matches LEA [reg - imm]!)
      if (op == SOP_SUB) {
        if (a == b) return this.mkConstI(0 as i64, bits);
        if (bk == SE_CONST_I64) {
          let negB = svMaskBits((0 as i64) - bImm, bits);
          if (negB == (0 as i64)) return a;
          return this.mkBin(SOP_ADD, a, this.mkConstI(negB, bits), bits);
        }
      }

      // Canonicalize power-of-2 MUL(x, 2^k) -> SHL(x, k) (matches x64-mir strength reduction!)
      if (op == SOP_MUL) {
        if (bk == SE_CONST_I64) {
          let p2 = svIsPow2Shift(bImm, bits);
          if (p2 == 0) return a;
          if (p2 > 0) return this.mkBin(SOP_SHL, a, this.mkConstI(p2 as i64, bits), bits);
          if (svMaskBits(bImm, bits) == (0 as i64)) return this.mkConstI(0 as i64, bits);
        } else if (ak == SE_CONST_I64) {
          let p2a = svIsPow2Shift(aImm, bits);
          if (p2a == 0) return b;
          if (p2a > 0) return this.mkBin(SOP_SHL, b, this.mkConstI(p2a as i64, bits), bits);
          if (svMaskBits(aImm, bits) == (0 as i64)) return this.mkConstI(0 as i64, bits);
        }
      }

      // Algebraic identities
      if (op == SOP_ADD) {
        if (ak == SE_CONST_I64 && svMaskBits(aImm, bits) == (0 as i64)) return b;
        if (bk == SE_CONST_I64 && svMaskBits(bImm, bits) == (0 as i64)) return a;
        // Associate nested constant adds: ADD(ADD(x, c1), c2) -> ADD(x, c1 + c2)
        if (ak == SE_BIN && this.op[a] == SOP_ADD && bk == SE_CONST_I64) {
          if (this.kind[this.b[a]] == SE_CONST_I64) {
            return this.mkBin(SOP_ADD, this.a[a], this.mkConstI(this.imm[this.b[a]] + bImm, bits), bits);
          }
        }
      }
      if (op == SOP_AND) {
        if (a == b) return a;
        if (ak == SE_CONST_I64 && svMaskBits(aImm, bits) == (0 as i64)) return this.mkConstI(0 as i64, bits);
        if (bk == SE_CONST_I64 && svMaskBits(bImm, bits) == (0 as i64)) return this.mkConstI(0 as i64, bits);
        if (ak == SE_CONST_I64 && svMaskBits(aImm, bits) == svAllOnes(bits)) return b;
        if (bk == SE_CONST_I64 && svMaskBits(bImm, bits) == svAllOnes(bits)) return a;
      }
      if (op == SOP_OR) {
        if (a == b) return a;
        if (ak == SE_CONST_I64 && svMaskBits(aImm, bits) == (0 as i64)) return b;
        if (bk == SE_CONST_I64 && svMaskBits(bImm, bits) == (0 as i64)) return a;
      }
      if (op == SOP_XOR) {
        if (a == b) return this.mkConstI(0 as i64, bits);
        if (ak == SE_CONST_I64 && svMaskBits(aImm, bits) == (0 as i64)) return b;
        if (bk == SE_CONST_I64 && svMaskBits(bImm, bits) == (0 as i64)) return a;
      }
      if (op == SOP_SHL || op == SOP_LSHR || op == SOP_ASHR) {
        let shMask = (63 if bits >= 64 else 31) as i64;
        if (bk == SE_CONST_I64 && (bImm & shMask) == (0 as i64)) return a;
      }

      // Normalize ICMP GT/GE/SGT/SGE -> LT/LE/SLT/SLE by swapping operands
      if (
        op == SOP_ICMP_SGT || op == SOP_ICMP_SGE || op == SOP_ICMP_UGT || op == SOP_ICMP_UGE ||
        op == SOP_FCMP_GT || op == SOP_FCMP_GE
      ) {
        let swOp = svSwapCmp(op);
        let tmp = a; a = b; b = tmp;
        op = swOp;
      }

      // Sort commutative operands canonically (constants at RHS for ADD/XOR/AND/OR/MUL)
      if (svIsCommutative(op)) {
        let aIsC = (this.kind[a] == SE_CONST_I64 || this.kind[a] == SE_CONST_F64);
        let bIsC = (this.kind[b] == SE_CONST_I64 || this.kind[b] == SE_CONST_F64);
        if (aIsC && !bIsC) {
          let tmp2 = a; a = b; b = tmp2;
        } else if (aIsC == bIsC && b < a) {
          let tmp3 = a; a = b; b = tmp3;
        }
      }

      // Normalize ICMP_NE(cmp, 0) -> cmp, ICMP_EQ(cmp, 1) -> cmp, ICMP_EQ(cmp, 0) -> negated cmp
      if ((op == SOP_ICMP_NE || op == SOP_ICMP_EQ) && this.kind[b] == SE_CONST_I64) {
        let bv2 = svMaskBits(this.imm[b], bits);
        let ak2 = this.kind[a];
        let aop2 = this.op[a];
        if (ak2 == SE_BIN && svIsCmpOp(aop2)) {
          if (op == SOP_ICMP_NE && bv2 == (0 as i64)) return a;
          if (op == SOP_ICMP_EQ && bv2 == (1 as i64)) return a;
          if (op == SOP_ICMP_EQ && bv2 == (0 as i64)) {
            let neg = svNegateCmp(aop2);
            if (neg >= 0) return this.mkBin(neg, this.a[a], this.b[a], this.bits[a]);
          }
          if (op == SOP_ICMP_NE && bv2 == (1 as i64)) {
            let neg2 = svNegateCmp(aop2);
            if (neg2 >= 0) return this.mkBin(neg2, this.a[a], this.b[a], this.bits[a]);
          }
        }
      }

      return this.internRaw(SE_BIN, op, bits, a, b, -1, 0 as i64);
    }
  }

  mkSelect(cond: i32, tVal: i32, fVal: i32, bits: i32): i32 {
    if (tVal == fVal) return tVal;
    if (this.isUndef(cond) || this.isUndef(tVal) || this.isUndef(fVal)) return 0;
    unsafe {
      let cc = cond;
      let tv = tVal;
      let fv = fVal;
      if (this.kind[cc] == SE_CONST_I64) {
        return tv if this.imm[cc] != (0 as i64) else fv;
      }
      // Normalize boolean wrapper ICMP_NE(x, 0) -> x, ICMP_EQ(x, 0) -> swap(t, f)
      if (this.kind[cc] == SE_BIN) {
        let cop = this.op[cc];
        let ca = this.a[cc];
        let cb = this.b[cc];
        let cbits = this.bits[cc];
        if (cop == SOP_ICMP_NE && this.kind[cb] == SE_CONST_I64 && svMaskBits(this.imm[cb], cbits) == (0 as i64)) {
          return this.mkSelect(ca, tv, fv, bits);
        }
        if (cop == SOP_ICMP_EQ && this.kind[cb] == SE_CONST_I64 && svMaskBits(this.imm[cb], cbits) == (0 as i64)) {
          return this.mkSelect(ca, fv, tv, bits);
        }
        // Canonicalize flipped integer comparisons in select condition
        if (svIsFlippedCmp(cop)) {
          let posOp = svNegateCmp(cop);
          if (posOp >= 0) {
            let posCond = this.mkBin(posOp, ca, cb, cbits);
            return this.internRaw(SE_SELECT, 0, bits, posCond, fv, tv, 0 as i64);
          }
        }
      }
      return this.internRaw(SE_SELECT, 0, bits, cc, tv, fv, 0 as i64);
    }
  }
}

function svStripWidthCasts(arena: SymValArena, id: i32): i32 {
  let cur = id;
  let steps = 0;
  while (steps < 16 && cur > 0 && cur < arena.count) {
    unsafe {
      if (arena.kind[cur] == SE_UN) {
        let uop = arena.op[cur];
        if (
          uop == SOP_ZEXT32 || uop == SOP_TRUNC32 ||
          uop == SOP_ZEXT1 || uop == SOP_TRUNC1 ||
          uop == SOP_ZEXT8 || uop == SOP_ZEXT16
        ) {
          let inner = arena.a[cur];
          if (uop == SOP_ZEXT32 || uop == SOP_TRUNC32) {
            cur = inner;
            steps += 1;
            continue;
          }
          if (arena.kind[inner] == SE_BIN && svIsCmpOp(arena.op[inner])) {
            cur = inner;
            steps += 1;
            continue;
          }
        }
      }
      break;
    }
  }
  return cur;
}

export function symExprEquiv(arena: SymValArena, a: i32, b: i32): bool {
  if (arena.isUndef(a) || arena.isUndef(b)) return false;
  if (a == b) return true;
  let sa = svStripWidthCasts(arena, a);
  let sb = svStripWidthCasts(arena, b);
  if (sa == sb) return true;
  unsafe {
    let ka = arena.kind[sa];
    let kb = arena.kind[sb];
    if (ka != kb) return false;
    if (ka == SE_CONST_I64) {
      let maskBits = arena.bits[sa] if arena.bits[sa] <= arena.bits[sb] else arena.bits[sb];
      return svMaskBits(arena.imm[sa], maskBits) == svMaskBits(arena.imm[sb], maskBits);
    }
    if (ka == SE_CONST_F64) {
      return arena.bits[sa] == arena.bits[sb] && arena.imm[sa] == arena.imm[sb];
    }
    if (ka == SE_PARAM) {
      return arena.a[sa] == arena.a[sb] && arena.op[sa] == arena.op[sb];
    }
    if (ka == SE_UN) {
      return arena.op[sa] == arena.op[sb] && symExprEquiv(arena, arena.a[sa], arena.a[sb]);
    }
    if (ka == SE_BIN) {
      if (arena.op[sa] != arena.op[sb]) return false;
      if (symExprEquiv(arena, arena.a[sa], arena.a[sb]) && symExprEquiv(arena, arena.b[sa], arena.b[sb])) {
        return true;
      }
      if (svIsCommutative(arena.op[sa])) {
        return symExprEquiv(arena, arena.a[sa], arena.b[sb]) && symExprEquiv(arena, arena.b[sa], arena.a[sb]);
      }
      return false;
    }
    if (ka == SE_SELECT) {
      if (
        symExprEquiv(arena, arena.a[sa], arena.a[sb]) &&
        symExprEquiv(arena, arena.b[sa], arena.b[sb]) &&
        symExprEquiv(arena, arena.c[sa], arena.c[sb])
      ) {
        return true;
      }
      // Also allow inverted condition with swapped arms
      let ca = arena.a[sa];
      let cb = arena.a[sb];
      if (arena.kind[ca] == SE_BIN && arena.kind[cb] == SE_BIN) {
        let negOp = svNegateCmp(arena.op[ca]);
        if (negOp >= 0 && negOp == arena.op[cb]) {
          let condEq = symExprEquiv(arena, arena.a[ca], arena.a[cb]) && symExprEquiv(arena, arena.b[ca], arena.b[cb]);
          if (condEq && symExprEquiv(arena, arena.b[sa], arena.c[sb]) && symExprEquiv(arena, arena.c[sa], arena.b[sb])) {
            return true;
          }
        }
      }
      return false;
    }
  }
  return false;
}

// ─── MIR Type Helpers ────────────────────────────────────────────────────────
function svMirTyBits(mod: MirModule, ty: i32): i32 {
  if (ty < 0 || ty >= mod.tyCount) return 32;
  unsafe {
    let k = mod.tyKind[ty];
    if (k == MIR_TY_VOID) return 0;
    if (k == MIR_TY_BOOL) return 1;
    if (k == MIR_TY_INT) return mod.tyBits[ty];
    if (k == MIR_TY_F32 || k == MIR_TY_PTR) return 32;
    if (k == MIR_TY_F64) return 64;
    if (k == MIR_TY_VEC) return 256 if mod.tyBits[ty] == 256 else 128;
  }
  return 32;
}

function svMirTyIsFloat(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe {
    let k = mod.tyKind[ty];
    return k == MIR_TY_F32 || k == MIR_TY_F64;
  }
}

function svMirTyIsVoid(mod: MirModule, ty: i32): bool {
  if (ty == TY_MIR_VOID || ty < 0 || ty >= mod.tyCount) return true;
  unsafe { return mod.tyKind[ty] == MIR_TY_VOID; }
}

// Returns >= 0 (SymValId) for supported acyclic pure/local-slot MIR functions,
// -1 for void functions, or -2 if the function uses unsupported ops or loops.
export function mirLiftFuncRetExpr(mod: MirModule, fn: MirFunc, arena: SymValArena): i32 {
  if (fn.linkage == LINK_IMPORT || fn.linkage == LINK_EXTERN_C) return -2;
  if (fn.blkCount <= 0) return -2;
  if (svMirTyIsVoid(mod, fn.retTy)) return -2;

  // Reject any function with loops (back-edges in simple DFS) or unsupported opcodes.
  let bc = fn.blkCount;
  if (bc > 64) return -2;
  unsafe {
    let vc = fn.valCount;
    let valExpr = alloc(((vc + 1) as usize) * 4) as i32*;
    let slotVal = alloc(((vc + 1) as usize) * 4) as i32*;
    for (let i = 0; i <= vc; i += 1) {
      valExpr[i] = 0;
      slotVal[i] = 0;
    }

    // Bind function parameters
    for (let pi = 0; pi < fn.paramCount; pi += 1) {
      let pv = fn.paramValStart + pi;
      if (pv >= 0 && pv < vc) {
        let pTy = fn.valTy[pv];
        if (pTy >= 0 && pTy < mod.tyCount && mod.tyKind[pTy] == MIR_TY_VEC) return -2;
        valExpr[pv] = arena.mkParam(pi, svMirTyBits(mod, pTy), svMirTyIsFloat(mod, pTy));
      }
    }

    // Detect loops via 3-color DFS (0=unvisited, 1=visiting, 2=done)
    let color = alloc((bc as usize) * 4) as i32*;
    for (let bi = 0; bi < bc; bi += 1) color[bi] = 0;
    let stkBlk = alloc(((bc + 4) as usize) * 4) as i32*;
    let stkSt = alloc(((bc + 4) as usize) * 4) as i32*;
    let sp = 1;
    stkBlk[0] = 0;
    stkSt[0] = 0;
    while (sp > 0) {
      let topIdx = sp - 1;
      let cur = stkBlk[topIdx];
      let st = stkSt[topIdx];
      if (st == 0) {
        color[cur] = 1;
        stkSt[topIdx] = 1;
        let top = fn.blkTermOp[cur];
        let s0 = fn.blkSucc0[cur] if (top == TERM_JMP || top == TERM_BR) else -1;
        if (s0 >= 0 && s0 < bc) {
          if (color[s0] == 1) return -2; // loop back-edge
          if (color[s0] == 0) {
            stkBlk[sp] = s0;
            stkSt[sp] = 0;
            sp += 1;
          }
        }
      } else if (st == 1) {
        stkSt[topIdx] = 2;
        let top = fn.blkTermOp[cur];
        let s1 = fn.blkSucc1[cur] if top == TERM_BR else -1;
        if (s1 >= 0 && s1 < bc) {
          if (color[s1] == 1) return -2; // loop back-edge
          if (color[s1] == 0) {
            stkBlk[sp] = s1;
            stkSt[sp] = 0;
            sp += 1;
          }
        }
      } else {
        color[cur] = 2;
        sp -= 1;
      }
    }

    // Recursive-free iterative DAG evaluation using post-order block simulation
    return mirLiftBlockRec(mod, fn, arena, 0, valExpr, slotVal, 0, vc);
  }
}

function svCloneI32(src: i32*, n: i32): i32* {
  unsafe {
    let dst = alloc((n as usize) * 4) as i32*;
    copyBytes(dst as usize, src as usize, (n as usize) * 4);
    return dst;
  }
}

function mirLiftBlockRec(
  mod: MirModule,
  fn: MirFunc,
  arena: SymValArena,
  bi: i32,
  valExpr: i32*,
  slotVal: i32*,
  depth: i32,
  vc: i32
): i32 {
  if (depth > 32 || bi < 0 || bi >= fn.blkCount) return -2;
  unsafe {
    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      let op = fn.instOp[ii] as i32;
      let ty = fn.instTy[ii];
      let dst = fn.instDstVal[ii];
      let ast = fn.instArgStart[ii];
      let ac = fn.instArgCount[ii] as i32;
      let ex = fn.instExtra[ii];
      let imm = fn.instImm64[ii];
      let bw = svMirTyBits(mod, ty);

      switch (op) {
        case MIR_OP_NOP:
        case MIR_OP_PROVED_GUARD:
        case MIR_OP_GHOST_ASSERT:
          break;
        case MIR_OP_LINEAR_MAKE:
        case MIR_OP_LINEAR_CONSUME:
        case MIR_OP_COPY: {
          if (dst >= 0 && dst < vc && ac >= 1) valExpr[dst] = valExpr[fn.argPool[ast]];
          break;
        }
        case MIR_OP_CONST_INT: {
          if (dst >= 0 && dst < vc) valExpr[dst] = arena.mkConstI(imm, bw);
          break;
        }
        case MIR_OP_CONST_BOOL: {
          if (dst >= 0 && dst < vc) valExpr[dst] = arena.mkConstI((1 if imm != (0 as i64) else 0) as i64, 1);
          break;
        }
        case MIR_OP_CONST_NULL: {
          if (dst >= 0 && dst < vc) valExpr[dst] = arena.mkConstI(0 as i64, bw);
          break;
        }
        case MIR_OP_CONST_FLOAT: {
          if (dst >= 0 && dst < vc) {
            if (bw == 32) valExpr[dst] = arena.mkConstF(svF64BitsToF32Bits(imm), 32);
            else valExpr[dst] = arena.mkConstF(imm, 64);
          }
          break;
        }
        case MIR_OP_STACK_SLOT: {
          if (imm != (0 as i64) || ex != 0) return -2;
          if (dst >= 0 && dst < vc) slotVal[dst] = 0;
          break;
        }
        case MIR_OP_STACK_STORE: {
          if (ac >= 2) {
            let sv = fn.argPool[ast];
            let vv = fn.argPool[ast + 1];
            if (sv >= 0 && sv < vc && vv >= 0 && vv < vc) slotVal[sv] = valExpr[vv];
          }
          break;
        }
        case MIR_OP_STACK_LOAD: {
          if (dst >= 0 && dst < vc && ac >= 1) {
            let sv = fn.argPool[ast];
            if (sv >= 0 && sv < vc) valExpr[dst] = slotVal[sv];
            if (arena.isUndef(valExpr[dst])) return -2;
          }
          break;
        }
        case MIR_OP_ADD:
        case MIR_OP_SUB:
        case MIR_OP_MUL:
        case MIR_OP_SDIV:
        case MIR_OP_UDIV:
        case MIR_OP_SREM:
        case MIR_OP_UREM:
        case MIR_OP_AND:
        case MIR_OP_OR:
        case MIR_OP_XOR:
        case MIR_OP_SHL:
        case MIR_OP_ASHR:
        case MIR_OP_LSHR: {
          if (dst < 0 || dst >= vc || ac < 2) return -2;
          let sop = SOP_ADD;
          if (op == MIR_OP_SUB) sop = SOP_SUB;
          else if (op == MIR_OP_MUL) sop = SOP_MUL;
          else if (op == MIR_OP_SDIV) sop = SOP_SDIV;
          else if (op == MIR_OP_UDIV) sop = SOP_UDIV;
          else if (op == MIR_OP_SREM) sop = SOP_SREM;
          else if (op == MIR_OP_UREM) sop = SOP_UREM;
          else if (op == MIR_OP_AND) sop = SOP_AND;
          else if (op == MIR_OP_OR) sop = SOP_OR;
          else if (op == MIR_OP_XOR) sop = SOP_XOR;
          else if (op == MIR_OP_SHL) sop = SOP_SHL;
          else if (op == MIR_OP_ASHR) sop = SOP_ASHR;
          else if (op == MIR_OP_LSHR) sop = SOP_LSHR;
          let lv = valExpr[fn.argPool[ast]];
          let rv = valExpr[fn.argPool[ast + 1]];
          valExpr[dst] = arena.mkBin(sop, lv, rv, 64 if bw >= 64 else 32);
          if (arena.isUndef(valExpr[dst])) return -2;
          break;
        }
        case MIR_OP_NEG: {
          if (dst < 0 || dst >= vc || ac < 1) return -2;
          valExpr[dst] = arena.mkUn(SOP_NEG, valExpr[fn.argPool[ast]], 64 if bw >= 64 else 32);
          break;
        }
        case MIR_OP_BITNOT: {
          if (dst < 0 || dst >= vc || ac < 1) return -2;
          valExpr[dst] = arena.mkUn(SOP_BITNOT, valExpr[fn.argPool[ast]], 64 if bw >= 64 else 32);
          break;
        }
        case MIR_OP_LNOT: {
          if (dst < 0 || dst >= vc || ac < 1) return -2;
          valExpr[dst] = arena.mkUn(SOP_LNOT, valExpr[fn.argPool[ast]], 1);
          break;
        }
        case MIR_OP_FADD:
        case MIR_OP_FSUB:
        case MIR_OP_FMUL:
        case MIR_OP_FDIV: {
          if (dst < 0 || dst >= vc || ac < 2) return -2;
          let fop = SOP_FADD;
          if (op == MIR_OP_FSUB) fop = SOP_FSUB;
          else if (op == MIR_OP_FMUL) fop = SOP_FMUL;
          else if (op == MIR_OP_FDIV) fop = SOP_FDIV;
          valExpr[dst] = arena.mkBin(fop, valExpr[fn.argPool[ast]], valExpr[fn.argPool[ast + 1]], bw);
          break;
        }
        case MIR_OP_FMA: {
          if (dst < 0 || dst >= vc || ac < 3) return -2;
          let mulE = arena.mkBin(SOP_FMUL, valExpr[fn.argPool[ast]], valExpr[fn.argPool[ast + 1]], bw);
          valExpr[dst] = arena.mkBin(SOP_FADD, mulE, valExpr[fn.argPool[ast + 2]], bw);
          break;
        }
        case MIR_OP_FNEG: {
          if (dst < 0 || dst >= vc || ac < 1) return -2;
          valExpr[dst] = arena.mkUn(SOP_FNEG, valExpr[fn.argPool[ast]], bw);
          break;
        }
        case MIR_OP_ICMP: {
          if (dst < 0 || dst >= vc || ac < 2) return -2;
          let lv = fn.argPool[ast];
          let rv = fn.argPool[ast + 1];
          let lbw = 64 if svMirTyBits(mod, fn.valTy[lv]) >= 64 else 32;
          let cop = svMirCcToSop(ex, false);
          valExpr[dst] = arena.mkBin(cop, valExpr[lv], valExpr[rv], lbw);
          break;
        }
        case MIR_OP_FCMP: {
          if (dst < 0 || dst >= vc || ac < 2) return -2;
          let lv = fn.argPool[ast];
          let rv = fn.argPool[ast + 1];
          let lbw = svMirTyBits(mod, fn.valTy[lv]);
          let cop = svMirCcToSop(ex, true);
          valExpr[dst] = arena.mkBin(cop, valExpr[lv], valExpr[rv], lbw);
          break;
        }
        case MIR_OP_SELECT:
        case MIR_OP_SELECT_CT: {
          if (dst < 0 || dst >= vc || ac < 3) return -2;
          valExpr[dst] = arena.mkSelect(
            valExpr[fn.argPool[ast]],
            valExpr[fn.argPool[ast + 1]],
            valExpr[fn.argPool[ast + 2]],
            bw
          );
          break;
        }
        case MIR_OP_CAST: {
          if (dst < 0 || dst >= vc || ac < 1) return -2;
          let sv = fn.argPool[ast];
          let sTy = fn.valTy[sv];
          let sBw = svMirTyBits(mod, sTy);
          let sF = svMirTyIsFloat(mod, sTy);
          let dF = svMirTyIsFloat(mod, ty);
          let se = valExpr[sv];
          if (ex == CAST_BITCAST) {
            if (sF && !dF) valExpr[dst] = arena.mkUn(SOP_BITCAST_F2I, se, bw);
            else if (!sF && dF) valExpr[dst] = arena.mkUn(SOP_BITCAST_I2F, se, bw);
            else valExpr[dst] = se;
          } else if (ex == CAST_SEXT) {
            let uop = SOP_SEXT32 if sBw == 32 else (SOP_SEXT16 if sBw == 16 else SOP_SEXT8);
            valExpr[dst] = arena.mkUn(uop, se, bw);
          } else if (ex == CAST_ZEXT || ex == CAST_PTRTOINT || ex == CAST_INTTOPTR) {
            let uop = SOP_ZEXT32 if sBw == 32 else (SOP_ZEXT16 if sBw == 16 else (SOP_ZEXT8 if sBw == 8 else SOP_ZEXT1));
            valExpr[dst] = arena.mkUn(uop, se, bw);
          } else if (ex == CAST_TRUNC) {
            let uop = SOP_TRUNC32 if bw == 32 else (SOP_TRUNC16 if bw == 16 else (SOP_TRUNC8 if bw == 8 else SOP_TRUNC1));
            valExpr[dst] = arena.mkUn(uop, se, bw);
          } else if (ex == CAST_SITOFP) {
            valExpr[dst] = arena.mkUn(SOP_SITOFP, se, bw);
          } else if (ex == CAST_UITOFP) {
            valExpr[dst] = arena.mkUn(SOP_UITOFP, se, bw);
          } else if (ex == CAST_FPTOSI) {
            valExpr[dst] = arena.mkUn(SOP_FPTOSI, se, bw);
          } else if (ex == CAST_FPTOUI) {
            valExpr[dst] = arena.mkUn(SOP_FPTOUI, se, bw);
          } else if (ex == CAST_FPEXT) {
            valExpr[dst] = arena.mkUn(SOP_FPEXT, se, bw);
          } else if (ex == CAST_FPTRUNC) {
            valExpr[dst] = arena.mkUn(SOP_FPTRUNC, se, bw);
          } else {
            return -2;
          }
          break;
        }
        default:
          return -2;
      }
      ii = fn.instNext[ii];
    }

    let top = fn.blkTermOp[bi];
    if (top == TERM_RET) {
      let rv = fn.blkRetVal[bi];
      if (rv < 0 || rv >= vc) return -2;
      let re = valExpr[rv];
      if (arena.isUndef(re)) return -2;
      return re;
    }
    if (top == TERM_JMP) {
      let s0 = fn.blkSucc0[bi];
      if (s0 < 0 || s0 >= fn.blkCount) return -2;
      let bps = fn.blkParamStart[s0];
      let bpc = fn.blkParamCount[s0];
      let a0s = fn.blkArg0Start[bi];
      let a0c = fn.blkArg0Count[bi];
      let nVal = svCloneI32(valExpr, vc + 1);
      let nSlot = svCloneI32(slotVal, vc + 1);
      for (let k = 0; k < bpc && k < a0c; k += 1) {
        nVal[fn.argPool[bps + k]] = valExpr[fn.argPool[a0s + k]];
      }
      return mirLiftBlockRec(mod, fn, arena, s0, nVal, nSlot, depth + 1, vc);
    }
    if (top == TERM_BR) {
      let cv = fn.blkCondVal[bi];
      if (cv < 0 || cv >= vc) return -2;
      let ce = valExpr[cv];
      if (arena.isUndef(ce)) return -2;
      let s0 = fn.blkSucc0[bi];
      let s1 = fn.blkSucc1[bi];
      if (s0 < 0 || s0 >= fn.blkCount || s1 < 0 || s1 >= fn.blkCount) return -2;

      let v0 = svCloneI32(valExpr, vc + 1);
      let sl0 = svCloneI32(slotVal, vc + 1);
      let bp0s = fn.blkParamStart[s0];
      let bp0c = fn.blkParamCount[s0];
      let a0s = fn.blkArg0Start[bi];
      let a0c = fn.blkArg0Count[bi];
      for (let k = 0; k < bp0c && k < a0c; k += 1) {
        v0[fn.argPool[bp0s + k]] = valExpr[fn.argPool[a0s + k]];
      }

      let v1 = svCloneI32(valExpr, vc + 1);
      let sl1 = svCloneI32(slotVal, vc + 1);
      let bp1s = fn.blkParamStart[s1];
      let bp1c = fn.blkParamCount[s1];
      let a1s = fn.blkArg1Start[bi];
      let a1c = fn.blkArg1Count[bi];
      for (let k = 0; k < bp1c && k < a1c; k += 1) {
        v1[fn.argPool[bp1s + k]] = valExpr[fn.argPool[a1s + k]];
      }

      let r0 = mirLiftBlockRec(mod, fn, arena, s0, v0, sl0, depth + 1, vc);
      if (r0 < 0) return -2;
      let r1 = mirLiftBlockRec(mod, fn, arena, s1, v1, sl1, depth + 1, vc);
      if (r1 < 0) return -2;
      let rbw = svMirTyBits(mod, fn.retTy);
      return arena.mkSelect(ce, r0, r1, rbw);
    }
    if (top == TERM_UNREACHABLE) {
      return -1;
    }
    return -2;
  }
}

// ─── Self-Contained x86-64 Machine-Code Decoder ──────────────────────────────
const XDEC_NOP: i32 = 1;
const XDEC_RET: i32 = 2;
const XDEC_UD2: i32 = 3;
const XDEC_PUSH: i32 = 4;
const XDEC_POP: i32 = 5;
const XDEC_MOV_RR: i32 = 6;
const XDEC_MOV_RI: i32 = 7;
const XDEC_MOV_RM: i32 = 8;
const XDEC_MOV_MR: i32 = 9;
const XDEC_MOV_MI: i32 = 10;
const XDEC_LEA: i32 = 11;
const XDEC_MOVSX_RR: i32 = 12;   // extra = srcBits (8, 16, 32)
const XDEC_MOVZX_RR: i32 = 13;   // extra = srcBits (8, 16)
const XDEC_ALU_RR: i32 = 14;     // extra = grp (0=ADD,1=OR,4=AND,5=SUB,6=XOR,7=CMP)
const XDEC_ALU_RM: i32 = 15;
const XDEC_ALU_RI: i32 = 16;
const XDEC_IMUL_RR: i32 = 17;
const XDEC_IMUL_RRI: i32 = 18;
const XDEC_TEST_RR: i32 = 19;
const XDEC_TEST_RI: i32 = 20;
const XDEC_SHIFT_RI: i32 = 21;   // extra = grp (0=ROL,1=ROR,4=SHL,5=SHR,7=SAR)
const XDEC_SHIFT_CL: i32 = 22;
const XDEC_NEG: i32 = 23;
const XDEC_NOT: i32 = 24;
const XDEC_SETCC: i32 = 25;      // extra = cc
const XDEC_CMOVCC: i32 = 26;     // extra = cc
const XDEC_JMP: i32 = 27;        // imm = target offset
const XDEC_JCC: i32 = 28;        // extra = cc, imm = target offset
const XDEC_CALL: i32 = 29;       // unsupported for proof -> UNVALIDATED
const XDEC_IDIV: i32 = 30;
const XDEC_DIV: i32 = 31;
const XDEC_CDQ: i32 = 32;
const XDEC_MUL: i32 = 33;        // 0xF7 /4 unsigned widening multiply
const XDEC_IMUL1: i32 = 34;      // 0xF7 /5 signed widening multiply
const XDEC_JMP_IND: i32 = 35;    // 0xFF /4 indirect jmp r64 / [mem] (jump table)
const XDEC_POPCNT: i32 = 36;     // F3 [REX] 0F B8
const XDEC_TZCNT: i32 = 37;      // F3 [REX] 0F BC
const XDEC_LZCNT: i32 = 38;      // F3 [REX] 0F BD
const XDEC_BSF: i32 = 39;        // [REX] 0F BC
const XDEC_SSE_MOV_XX: i32 = 40; // extra = 32 (ss) | 64 (sd) | 128 (dqu/ups/upd)
const XDEC_SSE_MOV_XM: i32 = 41;
const XDEC_SSE_MOV_MX: i32 = 42;
const XDEC_SSE_ALU_XX: i32 = 43; // extra = SOP_*, width = 32/64
const XDEC_MOV_XR: i32 = 44;     // GPR -> XMM (movd/movq)
const XDEC_MOV_RX: i32 = 45;     // XMM -> GPR (movd/movq)
const XDEC_CVT_SD2SS: i32 = 46;
const XDEC_CVT_SS2SD: i32 = 47;
const XDEC_CVTSI2F: i32 = 48;    // width = 32/64 float, extra = src gpr width
const XDEC_CVTTF2SI: i32 = 49;   // width = 32/64 gpr, extra = src float width
const XDEC_UCOMI: i32 = 50;      // extra = 32 (ss) | 64 (sd)
const XDEC_SSE_BIT_XX: i32 = 51; // extra = SOP_AND/OR/XOR
const XDEC_AVX_ALU: i32 = 52;    // extra = SOP_VADD_F32/VMUL_F32/VADD_F64/VMUL_F64/etc., vvvv = src1
const XDEC_AVX_MOV: i32 = 53;
const XDEC_BSR: i32 = 54;        // [REX] 0F BD
const XDEC_UNSUPPORTED: i32 = 99;

export class X64DecInst {
  kind: i32;
  off: i32;
  len: i32;
  w64: bool;
  opSize16: bool;
  dst: i32;
  src: i32;
  src2: i32;      // VEX vvvv
  base: i32;
  idx: i32;
  scale: i32;
  disp: i32;
  isMem: bool;
  isRip: bool;
  imm: i64;
  extra: i32;
  width: i32;     // 32 / 64 / 128 / 256

  constructor() {
    this.kind = 0;
    this.off = 0;
    this.len = 0;
    this.w64 = false;
    this.opSize16 = false;
    this.dst = -1;
    this.src = -1;
    this.src2 = -1;
    this.base = -1;
    this.idx = -1;
    this.scale = 0;
    this.disp = 0;
    this.isMem = false;
    this.isRip = false;
    this.imm = 0 as i64;
    this.extra = 0;
    this.width = 32;
  }

  reset(off: i32): void {
    this.kind = 0;
    this.off = off;
    this.len = 0;
    this.w64 = false;
    this.opSize16 = false;
    this.dst = -1;
    this.src = -1;
    this.src2 = -1;
    this.base = -1;
    this.idx = -1;
    this.scale = 0;
    this.disp = 0;
    this.isMem = false;
    this.isRip = false;
    this.imm = 0 as i64;
    this.extra = 0;
    this.width = 32;
  }
}

function rdU8(ptr: usize, off: i32): i32 {
  unsafe { return (ptr as u8*)[off] as i32; }
}

function rdI8(ptr: usize, off: i32): i32 {
  let v = rdU8(ptr, off);
  if (v >= 128) return v - 256;
  return v;
}

function rdI32LE(ptr: usize, off: i32): i32 {
  let b0 = rdU8(ptr, off);
  let b1 = rdU8(ptr, off + 1);
  let b2 = rdU8(ptr, off + 2);
  let b3 = rdU8(ptr, off + 3);
  return b0 | (b1 << 8) | (b2 << 16) | (b3 << 24);
}

function rdU16LE(ptr: usize, off: i32): i32 {
  return rdU8(ptr, off) | (rdU8(ptr, off + 1) << 8);
}

function rdI64LE(ptr: usize, off: i32): i64 {
  let lo = (rdI32LE(ptr, off) as i64) & (0xffffffff as i64);
  let hi = (rdI32LE(ptr, off + 4) as i64) << (32 as i64);
  return lo | hi;
}

function decodeModRM(
  ptr: usize,
  codeLen: i32,
  pos: i32,
  rexR: i32,
  rexX: i32,
  rexB: i32,
  out: X64DecInst,
  regOut: i32*,
  rmOut: i32*
): i32 {
  if (pos >= codeLen) return -1;
  let m = rdU8(ptr, pos);
  pos += 1;
  let mod = (m >> 6) & 3;
  let reg = ((m >> 3) & 7) | (rexR << 3);
  let rmLow = m & 7;
  let rm = rmLow | (rexB << 3);
  unsafe {
    regOut[0] = reg;
    rmOut[0] = rm;
  }
  if (mod == 3) {
    out.isMem = false;
    return pos;
  }
  out.isMem = true;
  out.isRip = false;
  out.base = -1;
  out.idx = -1;
  out.scale = 0;
  out.disp = 0;
  if (rmLow == 4) {
    if (pos >= codeLen) return -1;
    let s = rdU8(ptr, pos);
    pos += 1;
    out.scale = (s >> 6) & 3;
    let rawIdx = ((s >> 3) & 7) | (rexX << 3);
    out.idx = -1 if rawIdx == 4 else rawIdx;
    let rawBaseLow = s & 7;
    if (mod == 0 && rawBaseLow == 5) {
      out.base = -1;
      if (pos + 4 > codeLen) return -1;
      out.disp = rdI32LE(ptr, pos);
      pos += 4;
      return pos;
    }
    out.base = rawBaseLow | (rexB << 3);
  } else if (mod == 0 && rmLow == 5) {
    out.isRip = true;
    out.base = -1;
    if (pos + 4 > codeLen) return -1;
    out.disp = rdI32LE(ptr, pos);
    pos += 4;
    return pos;
  } else {
    out.base = rm;
  }
  if (mod == 1) {
    if (pos >= codeLen) return -1;
    out.disp = rdI8(ptr, pos);
    pos += 1;
  } else if (mod == 2) {
    if (pos + 4 > codeLen) return -1;
    out.disp = rdI32LE(ptr, pos);
    pos += 4;
  }
  return pos;
}

export function decodeX64Inst(codePtr: usize, codeLen: i32, off: i32, out: X64DecInst): bool {
  out.reset(off);
  if (off < 0 || off >= codeLen) return false;
  let pos = off;
  let pfx66 = false;
  let pfxF2 = false;
  let pfxF3 = false;
  let pfxLock = false;
  let rexW = false;
  let rexR = 0;
  let rexX = 0;
  let rexB = 0;

  // Legacy prefixes
  while (pos < codeLen) {
    let b = rdU8(codePtr, pos);
    if (b == 0x66) { pfx66 = true; pos += 1; }
    else if (b == 0xf2) { pfxF2 = true; pos += 1; }
    else if (b == 0xf3) { pfxF3 = true; pos += 1; }
    else if (b == 0xf0) { pfxLock = true; pos += 1; }
    else break;
  }
  if (pos >= codeLen) return false;
  out.opSize16 = pfx66;

  // Optional VEX 2-byte / 3-byte prefix
  let firstB = rdU8(codePtr, pos);
  if (firstB == 0xc5 || firstB == 0xc4) {
    let mmmm = 1;
    let vexL = 0;
    let vexPp = 0;
    let vexV = 0;
    let vexW = 0;
    if (firstB == 0xc5) {
      if (pos + 3 > codeLen) return false;
      let v1 = rdU8(codePtr, pos + 1);
      rexR = 0 if ((v1 & 0x80) != 0) else 1;
      vexV = ((v1 >> 3) & 0x0f) ^ 0x0f;
      vexL = (v1 >> 2) & 1;
      vexPp = v1 & 3;
      pos += 2;
    } else {
      if (pos + 4 > codeLen) return false;
      let v1 = rdU8(codePtr, pos + 1);
      let v2 = rdU8(codePtr, pos + 2);
      rexR = 0 if ((v1 & 0x80) != 0) else 1;
      rexX = 0 if ((v1 & 0x40) != 0) else 1;
      rexB = 0 if ((v1 & 0x20) != 0) else 1;
      mmmm = v1 & 0x1f;
      vexW = (v2 >> 7) & 1;
      vexV = ((v2 >> 3) & 0x0f) ^ 0x0f;
      vexL = (v2 >> 2) & 1;
      vexPp = v2 & 3;
      pos += 3;
    }
    if (pos >= codeLen) return false;
    let vop = rdU8(codePtr, pos);
    pos += 1;
    if (vop == 0x77 && mmmm == 1) {
      // VZEROUPPER
      out.kind = XDEC_NOP;
      out.len = pos - off;
      return true;
    }
    unsafe {
      let regArr = alloc(4) as i32*;
      let rmArr = alloc(4) as i32*;
      let np = decodeModRM(codePtr, codeLen, pos, rexR, rexX, rexB, out, regArr, rmArr);
      if (np < 0) return false;
      pos = np;
      // Consume trailing imm8 for 0F3A (e.g. vextracti128/vextractf128/vblendvps/vblendvpd) and vcmpps/vcmppd
      if (mmmm == 3 || (mmmm == 1 && vop == 0xc2)) {
        if (pos >= codeLen) return false;
        out.imm = rdU8(codePtr, pos) as i64;
        pos += 1;
      }
      out.dst = regArr[0];
      out.src = rmArr[0];
      out.src2 = vexV;
      out.w64 = (vexW != 0);
      out.width = 256 if vexL != 0 else 128;
      if (mmmm == 1 && (vexPp == 0 || vexPp == 1) && (vop == 0x58 || vop == 0x59 || vop == 0x5c || vop == 0x5e)) {
        out.kind = XDEC_AVX_ALU;
        let isPd = (vexPp == 1);
        if (vop == 0x58) out.extra = SOP_VADD_F64 if isPd else SOP_VADD_F32;
        else if (vop == 0x59) out.extra = SOP_VMUL_F64 if isPd else SOP_VMUL_F32;
        else if (vop == 0x5c) out.extra = SOP_VSUB_F64 if isPd else SOP_VSUB_F32;
        else out.extra = SOP_VDIV_F64 if isPd else SOP_VDIV_F32;
      } else if (mmmm == 1 && (vop == 0x6f || vop == 0x7f || vop == 0x10 || vop == 0x11)) {
        out.kind = XDEC_AVX_MOV;
        out.extra = vop;
      } else {
        // VEX i64x4 / i32x8 / integer / broadcast / extract ops decode cleanly as UNVALIDATED
        out.kind = XDEC_UNSUPPORTED;
      }
      out.len = pos - off;
      return true;
    }
  }

  // Optional REX prefix
  if (firstB >= 0x40 && firstB <= 0x4f) {
    rexW = (firstB & 8) != 0;
    rexR = 1 if ((firstB & 4) != 0) else 0;
    rexX = 1 if ((firstB & 2) != 0) else 0;
    rexB = 1 if ((firstB & 1) != 0) else 0;
    pos += 1;
    if (pos >= codeLen) return false;
  }
  out.w64 = rexW;
  out.width = 64 if rexW else 32;

  if (pfxLock) {
    out.kind = XDEC_UNSUPPORTED;
    out.len = (pos - off) + 1;
    return true;
  }

  let op = rdU8(codePtr, pos);
  pos += 1;

  // Single-byte NOP / RET / CDQ / CQO / PUSH / POP / JMP / Jcc / CALL
  if (op == 0x90) {
    out.kind = XDEC_NOP;
    out.len = pos - off;
    return true;
  }
  if (op == 0xc3) {
    out.kind = XDEC_RET;
    out.len = pos - off;
    return true;
  }
  if (op == 0x99) {
    out.kind = XDEC_CDQ;
    out.len = pos - off;
    return true;
  }
  if (op >= 0x50 && op <= 0x57) {
    out.kind = XDEC_PUSH;
    out.src = (op - 0x50) | (rexB << 3);
    out.len = pos - off;
    return true;
  }
  if (op >= 0x58 && op <= 0x5f) {
    out.kind = XDEC_POP;
    out.dst = (op - 0x58) | (rexB << 3);
    out.len = pos - off;
    return true;
  }
  if (op >= 0xb8 && op <= 0xbf) {
    out.kind = XDEC_MOV_RI;
    out.dst = (op - 0xb8) | (rexB << 3);
    if (rexW) {
      if (pos + 8 > codeLen) return false;
      out.imm = rdI64LE(codePtr, pos);
      pos += 8;
    } else {
      if (pos + 4 > codeLen) return false;
      out.imm = (rdI32LE(codePtr, pos) as i64) & (0xffffffff as i64);
      pos += 4;
    }
    out.len = pos - off;
    return true;
  }
  if (op == 0xe9) {
    if (pos + 4 > codeLen) return false;
    let rel = rdI32LE(codePtr, pos);
    pos += 4;
    out.kind = XDEC_JMP;
    out.imm = (pos + rel) as i64;
    out.len = pos - off;
    return true;
  }
  if (op == 0xeb) {
    if (pos >= codeLen) return false;
    let rel = rdI8(codePtr, pos);
    pos += 1;
    out.kind = XDEC_JMP;
    out.imm = (pos + rel) as i64;
    out.len = pos - off;
    return true;
  }
  if (op >= 0x70 && op <= 0x7f) {
    if (pos >= codeLen) return false;
    let rel = rdI8(codePtr, pos);
    pos += 1;
    out.kind = XDEC_JCC;
    out.extra = op - 0x70;
    out.imm = (pos + rel) as i64;
    out.len = pos - off;
    return true;
  }
  if (op == 0xe8) {
    if (pos + 4 > codeLen) return false;
    let rel = rdI32LE(codePtr, pos);
    pos += 4;
    out.kind = XDEC_CALL;
    out.imm = (pos + rel) as i64;
    out.len = pos - off;
    return true;
  }

  // Two-byte 0x0F escape
  if (op == 0x0f) {
    if (pos >= codeLen) return false;
    let op2 = rdU8(codePtr, pos);
    pos += 1;

    if (op2 == 0x0b) {
      out.kind = XDEC_UD2;
      out.len = pos - off;
      return true;
    }
    if (op2 == 0x05) {
      out.kind = XDEC_UNSUPPORTED;
      out.len = pos - off;
      return true;
    }
    if (op2 >= 0x80 && op2 <= 0x8f) {
      if (pos + 4 > codeLen) return false;
      let rel = rdI32LE(codePtr, pos);
      pos += 4;
      out.kind = XDEC_JCC;
      out.extra = op2 - 0x80;
      out.imm = (pos + rel) as i64;
      out.len = pos - off;
      return true;
    }

    // 0x0F 0x3A SSE4.1 (ROUNDSD/ROUNDSS)
    if (op2 == 0x3a) {
      if (pos >= codeLen) return false;
      let op3 = rdU8(codePtr, pos);
      pos += 1;
      unsafe {
        let regArr = alloc(4) as i32*;
        let rmArr = alloc(4) as i32*;
        let np = decodeModRM(codePtr, codeLen, pos, rexR, rexX, rexB, out, regArr, rmArr);
        if (np < 0 || np >= codeLen) return false;
        let imm8 = rdU8(codePtr, np);
        pos = np + 1;
        out.dst = regArr[0];
        out.src = rmArr[0];
        out.imm = imm8 as i64;
        out.kind = XDEC_UNSUPPORTED;
        if (op3 == 0x0a || op3 == 0x0b) {
          out.kind = XDEC_SSE_ALU_XX;
          out.width = 32 if op3 == 0x0a else 64;
          out.extra = SOP_FTRUNC if (imm8 & 3) == 3 else (SOP_FCEIL if (imm8 & 3) == 2 else (SOP_FFLOOR if (imm8 & 3) == 1 else SOP_FNEAREST));
        }
        out.len = pos - off;
        return true;
      }
    }

    // 0x0F ModRM instructions
    unsafe {
      let regArr = alloc(4) as i32*;
      let rmArr = alloc(4) as i32*;
      let np = decodeModRM(codePtr, codeLen, pos, rexR, rexX, rexB, out, regArr, rmArr);
      if (np < 0) return false;
      pos = np;
      let reg = regArr[0];
      let rm = rmArr[0];

      if (op2 == 0x1f) {
        out.kind = XDEC_NOP;
      } else if (op2 == 0xbe || op2 == 0xbf) {
        out.kind = XDEC_MOVSX_RR;
        out.dst = reg;
        out.src = rm;
        out.extra = 8 if op2 == 0xbe else 16;
      } else if (op2 == 0xb6 || op2 == 0xb7) {
        out.kind = XDEC_MOVZX_RR;
        out.dst = reg;
        out.src = rm;
        out.extra = 8 if op2 == 0xb6 else 16;
      } else if (op2 == 0xb8 && pfxF3) {
        out.kind = XDEC_POPCNT;
        out.dst = reg;
        out.src = rm;
        out.width = 64 if rexW else 32;
      } else if (op2 == 0xbc) {
        out.kind = XDEC_TZCNT if pfxF3 else XDEC_BSF;
        out.dst = reg;
        out.src = rm;
        out.width = 64 if rexW else 32;
      } else if (op2 == 0xbd) {
        out.kind = XDEC_LZCNT if pfxF3 else XDEC_BSR;
        out.dst = reg;
        out.src = rm;
        out.width = 64 if rexW else 32;
      } else if (op2 == 0xaf) {
        out.kind = XDEC_IMUL_RR;
        out.dst = reg;
        out.src = rm;
      } else if (op2 >= 0x90 && op2 <= 0x9f) {
        out.kind = XDEC_SETCC;
        out.dst = rm;
        out.extra = op2 - 0x90;
      } else if (op2 >= 0x40 && op2 <= 0x4f) {
        out.kind = XDEC_CMOVCC;
        out.dst = reg;
        out.src = rm;
        out.extra = op2 - 0x40;
      } else if (op2 == 0x10 || op2 == 0x6f) {
        out.kind = XDEC_SSE_MOV_XM if out.isMem else XDEC_SSE_MOV_XX;
        out.dst = reg;
        out.src = rm;
        out.width = 64 if pfxF2 else (32 if pfxF3 else 128);
      } else if (op2 == 0x11 || op2 == 0x7f) {
        out.kind = XDEC_SSE_MOV_MX if out.isMem else XDEC_SSE_MOV_XX;
        out.dst = rm;
        out.src = reg;
        out.width = 64 if pfxF2 else (32 if pfxF3 else 128);
      } else if (op2 == 0x6e) {
        out.kind = XDEC_MOV_XR;
        out.dst = reg;
        out.src = rm;
        out.width = 64 if rexW else 32;
      } else if (op2 == 0x7e) {
        out.kind = XDEC_MOV_RX;
        out.dst = rm;
        out.src = reg;
        out.width = 64 if rexW else 32;
      } else if (op2 == 0x58 || op2 == 0x59 || op2 == 0x5c || op2 == 0x5e || op2 == 0x5d || op2 == 0x5f || op2 == 0x51) {
        out.kind = XDEC_SSE_ALU_XX;
        out.dst = reg;
        out.src = rm;
        let isScalar = pfxF2 || pfxF3;
        out.width = 64 if pfxF2 else (32 if pfxF3 else 128);
        if (isScalar) {
          if (op2 == 0x58) out.extra = SOP_FADD;
          else if (op2 == 0x59) out.extra = SOP_FMUL;
          else if (op2 == 0x5c) out.extra = SOP_FSUB;
          else if (op2 == 0x5e) out.extra = SOP_FDIV;
          else if (op2 == 0x5d) out.extra = SOP_FMIN;
          else if (op2 == 0x5f) out.extra = SOP_FMAX;
          else out.extra = SOP_FSQRT;
        } else {
          let isPd = pfx66;
          if (op2 == 0x58) out.extra = SOP_VADD_F64 if isPd else SOP_VADD_F32;
          else if (op2 == 0x59) out.extra = SOP_VMUL_F64 if isPd else SOP_VMUL_F32;
          else if (op2 == 0x5c) out.extra = SOP_VSUB_F64 if isPd else SOP_VSUB_F32;
          else if (op2 == 0x5e) out.extra = SOP_VDIV_F64 if isPd else SOP_VDIV_F32;
          else out.kind = XDEC_UNSUPPORTED;
        }
      } else if (op2 == 0x54 || op2 == 0x56 || op2 == 0x57) {
        out.kind = XDEC_SSE_BIT_XX;
        out.dst = reg;
        out.src = rm;
        out.extra = SOP_AND if op2 == 0x54 else (SOP_OR if op2 == 0x56 else SOP_XOR);
        out.width = 128;
      } else if (op2 == 0x5a) {
        out.dst = reg;
        out.src = rm;
        if (pfxF2) { out.kind = XDEC_CVT_SD2SS; out.width = 32; }
        else if (pfxF3) { out.kind = XDEC_CVT_SS2SD; out.width = 64; }
        else out.kind = XDEC_UNSUPPORTED;
      } else if (op2 == 0x2a) {
        out.kind = XDEC_CVTSI2F;
        out.dst = reg;
        out.src = rm;
        out.width = 64 if pfxF2 else 32;
        out.extra = 64 if rexW else 32;
      } else if (op2 == 0x2c) {
        out.kind = XDEC_CVTTF2SI;
        out.dst = reg;
        out.src = rm;
        out.width = 64 if rexW else 32;
        out.extra = 64 if pfxF2 else 32;
      } else if (op2 == 0x2e) {
        out.kind = XDEC_UCOMI;
        out.dst = reg;
        out.src = rm;
        out.extra = 64 if pfx66 else 32;
      } else {
        out.kind = XDEC_UNSUPPORTED;
      }
      out.len = pos - off;
      return true;
    }
  }

  // Standard 1-byte ModRM instructions
  unsafe {
    let regArr = alloc(4) as i32*;
    let rmArr = alloc(4) as i32*;
    let np = decodeModRM(codePtr, codeLen, pos, rexR, rexX, rexB, out, regArr, rmArr);
    if (np < 0) return false;
    pos = np;
    let reg = regArr[0];
    let rm = rmArr[0];

    if (op == 0x89) {
      out.kind = XDEC_MOV_MR if out.isMem else XDEC_MOV_RR;
      out.dst = rm;
      out.src = reg;
    } else if (op == 0x8b) {
      out.kind = XDEC_MOV_RM if out.isMem else XDEC_MOV_RR;
      out.dst = reg;
      out.src = rm;
    } else if (op == 0x88) {
      out.kind = XDEC_MOV_MR if out.isMem else XDEC_MOV_RR;
      out.dst = rm;
      out.src = reg;
      out.width = 8;
    } else if (op == 0x8d) {
      out.kind = XDEC_LEA;
      out.dst = reg;
    } else if (op == 0x63) {
      out.kind = XDEC_MOVSX_RR;
      out.dst = reg;
      out.src = rm;
      out.extra = 32;
    } else if (op == 0x85) {
      out.kind = XDEC_TEST_RR;
      out.dst = rm;
      out.src = reg;
    } else if (op == 0x01 || op == 0x09 || op == 0x21 || op == 0x29 || op == 0x31 || op == 0x39) {
      out.kind = XDEC_ALU_RR;
      out.dst = rm;
      out.src = reg;
      out.extra = (op - 1) >> 3; // 0,1,4,5,6,7
    } else if (op == 0x03 || op == 0x0b || op == 0x23 || op == 0x2b || op == 0x33 || op == 0x3b) {
      out.kind = XDEC_ALU_RM if out.isMem else XDEC_ALU_RR;
      out.dst = reg;
      out.src = rm;
      out.extra = (op - 3) >> 3;
    } else if (op == 0x81 || op == 0x83) {
      out.kind = XDEC_ALU_RI;
      out.dst = rm;
      out.extra = reg & 7;
      if (op == 0x83) {
        if (pos >= codeLen) return false;
        out.imm = rdI8(codePtr, pos) as i64;
        pos += 1;
      } else {
        if (pos + 4 > codeLen) return false;
        out.imm = rdI32LE(codePtr, pos) as i64;
        pos += 4;
      }
    } else if (op == 0xc7) {
      if (pos + 4 > codeLen) return false;
      out.imm = rdI32LE(codePtr, pos) as i64;
      pos += 4;
      out.kind = XDEC_MOV_MI if out.isMem else XDEC_MOV_RI;
      out.dst = rm;
    } else if (op == 0x69 || op == 0x6b) {
      out.kind = XDEC_IMUL_RRI;
      out.dst = reg;
      out.src = rm;
      if (op == 0x6b) {
        if (pos >= codeLen) return false;
        out.imm = rdI8(codePtr, pos) as i64;
        pos += 1;
      } else {
        if (pos + 4 > codeLen) return false;
        out.imm = rdI32LE(codePtr, pos) as i64;
        pos += 4;
      }
    } else if (op == 0xc1 || op == 0xd1 || op == 0xd3) {
      out.dst = rm;
      out.extra = reg & 7;
      if (op == 0xc1) {
        if (pos >= codeLen) return false;
        out.kind = XDEC_SHIFT_RI;
        out.imm = rdU8(codePtr, pos) as i64;
        pos += 1;
      } else if (op == 0xd1) {
        out.kind = XDEC_SHIFT_RI;
        out.imm = 1 as i64;
      } else {
        out.kind = XDEC_SHIFT_CL;
      }
    } else if (op == 0xf7) {
      let grp = reg & 7;
      out.dst = rm;
      if (grp == 0) {
        if (pos + 4 > codeLen) return false;
        out.kind = XDEC_TEST_RI;
        out.imm = rdI32LE(codePtr, pos) as i64;
        pos += 4;
      } else if (grp == 2) {
        out.kind = XDEC_NOT;
      } else if (grp == 3) {
        out.kind = XDEC_NEG;
      } else if (grp == 4) {
        out.kind = XDEC_MUL;
      } else if (grp == 5) {
        out.kind = XDEC_IMUL1;
      } else if (grp == 6) {
        out.kind = XDEC_DIV;
      } else if (grp == 7) {
        out.kind = XDEC_IDIV;
      } else {
        out.kind = XDEC_UNSUPPORTED;
      }
    } else if (op == 0xff) {
      let grp = reg & 7;
      if (grp == 2) out.kind = XDEC_CALL;
      else if (grp == 4) {
        out.kind = XDEC_JMP_IND;
        out.dst = rm;
      } else out.kind = XDEC_UNSUPPORTED;
    } else {
      out.kind = XDEC_UNSUPPORTED;
    }
    out.len = pos - off;
    return true;
  }
}

// ─── Symbolic x86-64 Machine State & Acyclic CFG Lifter ──────────────────────
const X64_MAX_SLOTS: i32 = 32;

// Track stack slots keyed by symbolic offset relative to entry RSP (i.e. rbp-disp or rsp+disp)
class X64SymState {
  gpr: i32*;
  gprDef: i32*;
  xmm: i32*;
  xmmDef: i32*;
  slotOff: i32*;
  slotVal: i32*;
  slotDef: i32*;
  slotCount: i32;
  rbpOff: i32;       // RBP offset relative to entry RSP (0 initially, -8 after push rbp; mov rbp, rsp)
  rspOff: i32;       // RSP offset relative to entry RSP
  hasRbpFrame: bool;
  flagKind: i32;     // 0=none, 1=CMP, 2=TEST, 3=UCOMI
  flagL: i32;
  flagR: i32;
  flagBits: i32;
  flagDef: i32;

  constructor() {
    unsafe {
      this.gpr = alloc(16 * 4) as i32*;
      this.gprDef = alloc(16 * 4) as i32*;
      this.xmm = alloc(16 * 4) as i32*;
      this.xmmDef = alloc(16 * 4) as i32*;
      this.slotOff = alloc((X64_MAX_SLOTS as usize) * 4) as i32*;
      this.slotVal = alloc((X64_MAX_SLOTS as usize) * 4) as i32*;
      this.slotDef = alloc((X64_MAX_SLOTS as usize) * 4) as i32*;
      for (let i = 0; i < 16; i += 1) {
        this.gpr[i] = 0;
        this.gprDef[i] = 0;
        this.xmm[i] = 0;
        this.xmmDef[i] = 0;
      }
      for (let i = 0; i < X64_MAX_SLOTS; i += 1) {
        this.slotOff[i] = 0;
        this.slotVal[i] = 0;
        this.slotDef[i] = 0;
      }
    }
    this.slotCount = 0;
    this.rbpOff = 0;
    this.rspOff = 0;
    this.hasRbpFrame = false;
    this.flagKind = 0;
    this.flagL = 0;
    this.flagR = 0;
    this.flagBits = 32;
    this.flagDef = 0;
  }

  clone(): X64SymState {
    let c = new X64SymState();
    unsafe {
      copyBytes(c.gpr as usize, this.gpr as usize, 16 * 4);
      copyBytes(c.gprDef as usize, this.gprDef as usize, 16 * 4);
      copyBytes(c.xmm as usize, this.xmm as usize, 16 * 4);
      copyBytes(c.xmmDef as usize, this.xmmDef as usize, 16 * 4);
      copyBytes(c.slotOff as usize, this.slotOff as usize, (X64_MAX_SLOTS as usize) * 4);
      copyBytes(c.slotVal as usize, this.slotVal as usize, (X64_MAX_SLOTS as usize) * 4);
      copyBytes(c.slotDef as usize, this.slotDef as usize, (X64_MAX_SLOTS as usize) * 4);
    }
    c.slotCount = this.slotCount;
    c.rbpOff = this.rbpOff;
    c.rspOff = this.rspOff;
    c.hasRbpFrame = this.hasRbpFrame;
    c.flagKind = this.flagKind;
    c.flagL = this.flagL;
    c.flagR = this.flagR;
    c.flagBits = this.flagBits;
    c.flagDef = this.flagDef;
    return c;
  }

  setSlot(relOff: i32, val: i32, defOff: i32): void {
    unsafe {
      for (let i = 0; i < this.slotCount; i += 1) {
        if (this.slotOff[i] == relOff) {
          this.slotVal[i] = val;
          this.slotDef[i] = defOff;
          return;
        }
      }
      if (this.slotCount < X64_MAX_SLOTS) {
        let idx = this.slotCount;
        this.slotOff[idx] = relOff;
        this.slotVal[idx] = val;
        this.slotDef[idx] = defOff;
        this.slotCount = idx + 1;
      }
    }
  }

  getSlot(relOff: i32): i32 {
    unsafe {
      for (let i = 0; i < this.slotCount; i += 1) {
        if (this.slotOff[i] == relOff) return this.slotVal[i];
      }
    }
    return 0;
  }

  getSlotDef(relOff: i32): i32 {
    unsafe {
      for (let i = 0; i < this.slotCount; i += 1) {
        if (this.slotOff[i] == relOff) return this.slotDef[i];
      }
    }
    return 0;
  }

  memRelOff(base: i32, disp: i32): i32 {
    if (base == 4) return this.rspOff + disp; // RSP
    if (base == 5 && this.hasRbpFrame) return this.rbpOff + disp; // RBP
    return 0x7fffffff;
  }
}

function x64CcToSop(cc: i32, isUcomi: bool): i32 {
  if (isUcomi) {
    switch (cc) {
      case 7: return SOP_FCMP_GT; // A
      case 3: return SOP_FCMP_GE; // AE
      case 4: return SOP_FCMP_EQ; // E
      case 5: return SOP_FCMP_NE; // NE
      case 2: return SOP_FCMP_LT; // B
      case 6: return SOP_FCMP_LE; // BE
      default: return -1;
    }
  }
  switch (cc) {
    case 4: return SOP_ICMP_EQ;
    case 5: return SOP_ICMP_NE;
    case 12: return SOP_ICMP_SLT;
    case 14: return SOP_ICMP_SLE;
    case 15: return SOP_ICMP_SGT;
    case 13: return SOP_ICMP_SGE;
    case 2: return SOP_ICMP_ULT;
    case 6: return SOP_ICMP_ULE;
    case 7: return SOP_ICMP_UGT;
    case 3: return SOP_ICMP_UGE;
    default: return -1;
  }
}

function x64EvalFlagCond(arena: SymValArena, st: X64SymState, cc: i32): i32 {
  if (st.flagKind == 1) {
    let sop = x64CcToSop(cc, false);
    if (sop < 0) return 0;
    return arena.mkBin(sop, st.flagL, st.flagR, st.flagBits);
  }
  if (st.flagKind == 2) {
    // TEST a, b
    if (st.flagL == st.flagR) {
      let z = arena.mkConstI(0 as i64, st.flagBits);
      let sop = x64CcToSop(cc, false);
      if (sop >= 0) return arena.mkBin(sop, st.flagL, z, st.flagBits);
      if (cc == 8) return arena.mkBin(SOP_ICMP_SLT, st.flagL, z, st.flagBits);
      if (cc == 9) return arena.mkBin(SOP_ICMP_SGE, st.flagL, z, st.flagBits);
    } else {
      let masked = arena.mkBin(SOP_AND, st.flagL, st.flagR, st.flagBits);
      let z = arena.mkConstI(0 as i64, st.flagBits);
      if (cc == 4) return arena.mkBin(SOP_ICMP_EQ, masked, z, st.flagBits);
      if (cc == 5) return arena.mkBin(SOP_ICMP_NE, masked, z, st.flagBits);
    }
  }
  if (st.flagKind == 3) {
    let sop = x64CcToSop(cc, true);
    if (sop >= 0) return arena.mkBin(sop, st.flagL, st.flagR, st.flagBits);
  }
  return 0;
}

function x64GrpToSop(grp: i32): i32 {
  switch (grp) {
    case 0: return SOP_ADD;
    case 1: return SOP_OR;
    case 4: return SOP_AND;
    case 5: return SOP_SUB;
    case 6: return SOP_XOR;
    default: return -1;
  }
}

function x64ShiftGrpToSop(grp: i32): i32 {
  switch (grp) {
    case 4: return SOP_SHL;
    case 5: return SOP_LSHR;
    case 7: return SOP_ASHR;
    default: return -1;
  }
}

function x64IntArgGpr(idx: i32): i32 {
  switch (idx) {
    case 0: return 7; // RDI
    case 1: return 6; // RSI
    case 2: return 2; // RDX
    case 3: return 1; // RCX
    case 4: return 8; // R8
    default: return 9; // R9
  }
}

// Returns result container via out fields:
//   resStatus: 1=ok (retExpr valid), 0=unvalidated (unsupported/call/loop), -1=mismatch/decode-error
class X64LiftRes {
  status: i32;
  retExpr: i32;
  retDefOff: i32;
  reason: u8*;

  constructor() {
    this.status = 0;
    this.retExpr = 0;
    this.retDefOff = 0;
    this.reason = "" as u8*;
  }
}

function x64InitEntryState(mod: MirModule, fn: MirFunc, arena: SymValArena): X64SymState {
  let st = new X64SymState();
  let intIdx = 0;
  let xmmIdx = 0;
  let stkIdx = 0;
  for (let pi = 0; pi < fn.paramCount; pi += 1) {
    let pv = fn.paramValStart + pi;
    let pTy = 6;
    unsafe { if (pv >= 0 && pv < fn.valCount) pTy = fn.valTy[pv]; }
    let isF = svMirTyIsFloat(mod, pTy);
    let bw = svMirTyBits(mod, pTy);
    let pExpr = arena.mkParam(pi, bw, isF);
    if (isF) {
      if (xmmIdx < 8) {
        unsafe {
          st.xmm[xmmIdx] = pExpr;
          st.xmmDef[xmmIdx] = 0;
        }
        xmmIdx += 1;
      } else {
        // Incoming overflow stack param at [entry_rsp + 8 + stkIdx * 8]
        st.setSlot(8 + stkIdx * 8, pExpr, 0);
        stkIdx += 1;
      }
    } else {
      if (intIdx < 6) {
        let reg = x64IntArgGpr(intIdx);
        unsafe {
          st.gpr[reg] = pExpr;
          st.gprDef[reg] = 0;
        }
        intIdx += 1;
      } else {
        st.setSlot(8 + stkIdx * 8, pExpr, 0);
        stkIdx += 1;
      }
    }
  }
  return st;
}

function x64ExecPath(
  codePtr: usize,
  codeLen: i32,
  startOff: i32,
  st: X64SymState,
  arena: SymValArena,
  retIsFloat: bool,
  retBits: i32,
  visited: i32*,
  visitCount: i32,
  stepsLeft: i32,
  out: X64LiftRes
): void {
  if (stepsLeft <= 0) {
    out.status = CODEGEN_VAL_UNVALIDATED;
    out.reason = "x64 path limit exceeded" as u8*;
    return;
  }
  let off = startOff;
  let inst = new X64DecInst();
  let iter = 0;
  while (iter < 256) {
    iter += 1;
    if (off < 0 || off >= codeLen) {
      out.status = CODEGEN_VAL_MISMATCH;
      out.retDefOff = off;
      out.reason = "x64 decode ran past end of code" as u8*;
      return;
    }
    if (!decodeX64Inst(codePtr, codeLen, off, inst)) {
      out.status = CODEGEN_VAL_MISMATCH;
      out.retDefOff = off;
      out.reason = "x64 invalid or truncated instruction" as u8*;
      return;
    }
    let nextOff = off + inst.len;
    let bw = 64 if inst.w64 else 32;

    switch (inst.kind) {
      case XDEC_NOP:
        off = nextOff;
        break;
      case XDEC_UD2:
        // Trap path (div0 / overflow guard) — not a valid return path.
        out.status = 2; // sentinel: pruned trap path
        return;
      case XDEC_CALL:
      case XDEC_UNSUPPORTED:
        out.status = CODEGEN_VAL_UNVALIDATED;
        out.retDefOff = off;
        out.reason = "x64 unsupported opcode or call" as u8*;
        return;
      case XDEC_JMP_IND:
        out.status = CODEGEN_VAL_UNVALIDATED;
        out.retDefOff = off;
        out.reason = "x64 indirect jump (jump table)" as u8*;
        return;
      case XDEC_POPCNT:
      case XDEC_TZCNT:
      case XDEC_LZCNT:
      case XDEC_BSF:
      case XDEC_BSR:
        out.status = CODEGEN_VAL_UNVALIDATED;
        out.retDefOff = off;
        out.reason = "x64 bit-manipulation opcode" as u8*;
        return;
      case XDEC_RET: {
        if (retIsFloat) {
          unsafe {
            out.retExpr = st.xmm[0];
            out.retDefOff = st.xmmDef[0];
          }
        } else {
          unsafe {
            out.retExpr = st.gpr[0];
            out.retDefOff = st.gprDef[0];
          }
        }
        if (arena.isUndef(out.retExpr)) {
          out.status = CODEGEN_VAL_UNVALIDATED;
          out.retDefOff = off;
          out.reason = "x64 undefined return value" as u8*;
          return;
        }
        out.status = CODEGEN_VAL_PROVED;
        return;
      }
      case XDEC_PUSH: {
        st.rspOff = st.rspOff - 8;
        unsafe { st.setSlot(st.rspOff, st.gpr[inst.src], st.gprDef[inst.src]); }
        off = nextOff;
        break;
      }
      case XDEC_POP: {
        let sv = st.getSlot(st.rspOff);
        let sd = st.getSlotDef(st.rspOff);
        unsafe {
          if (inst.dst >= 0 && inst.dst < 16) {
            st.gpr[inst.dst] = sv;
            st.gprDef[inst.dst] = sd;
          }
        }
        st.rspOff = st.rspOff + 8;
        off = nextOff;
        break;
      }
      case XDEC_MOV_RR: {
        if (inst.dst == 5 && inst.src == 4 && inst.w64) {
          st.rbpOff = st.rspOff;
          st.hasRbpFrame = true;
        }
        unsafe {
          st.gpr[inst.dst] = st.gpr[inst.src];
          st.gprDef[inst.dst] = st.gprDef[inst.src];
        }
        off = nextOff;
        break;
      }
      case XDEC_MOV_RI: {
        unsafe {
          st.gpr[inst.dst] = arena.mkConstI(inst.imm, bw);
          st.gprDef[inst.dst] = off;
        }
        off = nextOff;
        break;
      }
      case XDEC_MOV_RM: {
        let ro = st.memRelOff(inst.base, inst.disp);
        if (inst.idx != -1 || inst.isRip || ro == 0x7fffffff) {
          out.status = CODEGEN_VAL_UNVALIDATED;
          out.retDefOff = off;
          out.reason = "x64 non-stack memory load" as u8*;
          return;
        }
        unsafe {
          st.gpr[inst.dst] = st.getSlot(ro);
          st.gprDef[inst.dst] = st.getSlotDef(ro);
        }
        off = nextOff;
        break;
      }
      case XDEC_MOV_MR: {
        let ro = st.memRelOff(inst.base, inst.disp);
        if (inst.idx != -1 || inst.isRip || ro == 0x7fffffff) {
          out.status = CODEGEN_VAL_UNVALIDATED;
          out.retDefOff = off;
          out.reason = "x64 non-stack memory store" as u8*;
          return;
        }
        unsafe { st.setSlot(ro, st.gpr[inst.src], st.gprDef[inst.src]); }
        off = nextOff;
        break;
      }
      case XDEC_MOV_MI: {
        let ro = st.memRelOff(inst.base, inst.disp);
        if (inst.idx != -1 || inst.isRip || ro == 0x7fffffff) {
          out.status = CODEGEN_VAL_UNVALIDATED;
          out.retDefOff = off;
          out.reason = "x64 non-stack immediate store" as u8*;
          return;
        }
        st.setSlot(ro, arena.mkConstI(inst.imm, bw), off);
        off = nextOff;
        break;
      }
      case XDEC_LEA: {
        if (inst.isRip) {
          out.status = CODEGEN_VAL_UNVALIDATED;
          out.retDefOff = off;
          out.reason = "x64 RIP-relative lea" as u8*;
          return;
        }
        let expr = 0;
        unsafe {
          if (inst.base >= 0) expr = st.gpr[inst.base];
          if (inst.idx >= 0) {
            let scaled = st.gpr[inst.idx];
            if (inst.scale > 0) scaled = arena.mkBin(SOP_SHL, scaled, arena.mkConstI(inst.scale as i64, bw), bw);
            expr = scaled if expr == 0 else arena.mkBin(SOP_ADD, expr, scaled, bw);
          }
          if (inst.disp != 0) {
            let dC = arena.mkConstI(inst.disp as i64, bw);
            expr = dC if expr == 0 else arena.mkBin(SOP_ADD, expr, dC, bw);
          }
          if (expr == 0) expr = arena.mkConstI(0 as i64, bw);
          st.gpr[inst.dst] = expr;
          st.gprDef[inst.dst] = off;
        }
        off = nextOff;
        break;
      }
      case XDEC_MOVSX_RR: {
        if (inst.isMem) {
          out.status = CODEGEN_VAL_UNVALIDATED;
          out.retDefOff = off;
          out.reason = "x64 memory movsxd/movsx" as u8*;
          return;
        }
        let uop = SOP_SEXT32 if inst.extra == 32 else (SOP_SEXT16 if inst.extra == 16 else SOP_SEXT8);
        unsafe {
          st.gpr[inst.dst] = arena.mkUn(uop, st.gpr[inst.src], bw);
          st.gprDef[inst.dst] = off;
        }
        off = nextOff;
        break;
      }
      case XDEC_MOVZX_RR: {
        if (inst.isMem) {
          out.status = CODEGEN_VAL_UNVALIDATED;
          out.retDefOff = off;
          return;
        }
        let uop = SOP_ZEXT16 if inst.extra == 16 else SOP_ZEXT8;
        unsafe {
          st.gpr[inst.dst] = arena.mkUn(uop, st.gpr[inst.src], bw);
          st.gprDef[inst.dst] = off;
        }
        off = nextOff;
        break;
      }
      case XDEC_ALU_RR: {
        unsafe {
          let l = st.gpr[inst.dst];
          let r = st.gpr[inst.src];
          if (inst.extra == 7) { // CMP
            st.flagKind = 1;
            st.flagL = l;
            st.flagR = r;
            st.flagBits = bw;
            st.flagDef = off;
          } else {
            let sop = x64GrpToSop(inst.extra);
            if (sop < 0) {
              out.status = CODEGEN_VAL_UNVALIDATED;
              out.retDefOff = off;
              return;
            }
            st.gpr[inst.dst] = arena.mkBin(sop, l, r, bw);
            st.gprDef[inst.dst] = off;
            st.flagKind = 0;
          }
        }
        off = nextOff;
        break;
      }
      case XDEC_ALU_RM: {
        let ro = st.memRelOff(inst.base, inst.disp);
        if (inst.idx != -1 || inst.isRip || ro == 0x7fffffff) {
          out.status = CODEGEN_VAL_UNVALIDATED;
          out.retDefOff = off;
          return;
        }
        unsafe {
          let l = st.gpr[inst.dst];
          let r = st.getSlot(ro);
          if (inst.extra == 7) {
            st.flagKind = 1;
            st.flagL = l;
            st.flagR = r;
            st.flagBits = bw;
            st.flagDef = off;
          } else {
            let sop = x64GrpToSop(inst.extra);
            if (sop < 0) {
              out.status = CODEGEN_VAL_UNVALIDATED;
              out.retDefOff = off;
              return;
            }
            st.gpr[inst.dst] = arena.mkBin(sop, l, r, bw);
            st.gprDef[inst.dst] = off;
            st.flagKind = 0;
          }
        }
        off = nextOff;
        break;
      }
      case XDEC_ALU_RI: {
        if (inst.isMem) {
          out.status = CODEGEN_VAL_UNVALIDATED;
          out.retDefOff = off;
          return;
        }
        // Stack pointer adjustment in prologue/epilogue
        if (inst.dst == 4 && inst.w64 && (inst.extra == 5 || inst.extra == 0)) {
          let delta = inst.imm as i32;
          st.rspOff = (st.rspOff - delta) if inst.extra == 5 else (st.rspOff + delta);
          st.flagKind = 0;
          off = nextOff;
          break;
        }
        unsafe {
          let l = st.gpr[inst.dst];
          let r = arena.mkConstI(inst.imm, bw);
          if (inst.extra == 7) {
            st.flagKind = 1;
            st.flagL = l;
            st.flagR = r;
            st.flagBits = bw;
            st.flagDef = off;
          } else {
            let sop = x64GrpToSop(inst.extra);
            st.gpr[inst.dst] = arena.mkBin(sop, l, r, bw);
            st.gprDef[inst.dst] = off;
            st.flagKind = 0;
          }
        }
        off = nextOff;
        break;
      }
      case XDEC_IMUL_RR: {
        if (inst.isMem) { out.status = CODEGEN_VAL_UNVALIDATED; out.retDefOff = off; return; }
        unsafe {
          st.gpr[inst.dst] = arena.mkBin(SOP_MUL, st.gpr[inst.dst], st.gpr[inst.src], bw);
          st.gprDef[inst.dst] = off;
          st.flagKind = 0;
        }
        off = nextOff;
        break;
      }
      case XDEC_IMUL_RRI: {
        if (inst.isMem) { out.status = CODEGEN_VAL_UNVALIDATED; out.retDefOff = off; return; }
        unsafe {
          st.gpr[inst.dst] = arena.mkBin(SOP_MUL, st.gpr[inst.src], arena.mkConstI(inst.imm, bw), bw);
          st.gprDef[inst.dst] = off;
          st.flagKind = 0;
        }
        off = nextOff;
        break;
      }
      case XDEC_TEST_RR: {
        unsafe {
          st.flagKind = 2;
          st.flagL = st.gpr[inst.dst];
          st.flagR = st.gpr[inst.src];
          st.flagBits = bw;
          st.flagDef = off;
        }
        off = nextOff;
        break;
      }
      case XDEC_TEST_RI: {
        unsafe {
          st.flagKind = 2;
          st.flagL = st.gpr[inst.dst];
          st.flagR = arena.mkConstI(inst.imm, bw);
          st.flagBits = bw;
          st.flagDef = off;
        }
        off = nextOff;
        break;
      }
      case XDEC_SHIFT_RI: {
        if (inst.isMem) { out.status = CODEGEN_VAL_UNVALIDATED; out.retDefOff = off; return; }
        let sop = x64ShiftGrpToSop(inst.extra);
        if (sop < 0) {
          out.status = CODEGEN_VAL_UNVALIDATED;
          out.retDefOff = off;
          if (inst.extra == 0 || inst.extra == 1) out.reason = "x64 rotate opcode" as u8*;
          else out.reason = "x64 unsupported shift opcode" as u8*;
          return;
        }
        unsafe {
          st.gpr[inst.dst] = arena.mkBin(sop, st.gpr[inst.dst], arena.mkConstI(inst.imm, bw), bw);
          st.gprDef[inst.dst] = off;
          st.flagKind = 0;
        }
        off = nextOff;
        break;
      }
      case XDEC_SHIFT_CL: {
        if (inst.isMem) { out.status = CODEGEN_VAL_UNVALIDATED; out.retDefOff = off; return; }
        let sop = x64ShiftGrpToSop(inst.extra);
        if (sop < 0) {
          out.status = CODEGEN_VAL_UNVALIDATED;
          out.retDefOff = off;
          if (inst.extra == 0 || inst.extra == 1) out.reason = "x64 rotate opcode" as u8*;
          else out.reason = "x64 unsupported shift opcode" as u8*;
          return;
        }
        unsafe {
          st.gpr[inst.dst] = arena.mkBin(sop, st.gpr[inst.dst], st.gpr[1], bw); // RCX
          st.gprDef[inst.dst] = off;
          st.flagKind = 0;
        }
        off = nextOff;
        break;
      }
      case XDEC_MUL:
      case XDEC_IMUL1: {
        if (inst.isMem) {
          out.status = CODEGEN_VAL_UNVALIDATED;
          out.retDefOff = off;
          out.reason = "x64 widening mul/imul memory operand" as u8*;
          return;
        }
        unsafe {
          st.gpr[0] = arena.mkBin(SOP_MUL, st.gpr[0], st.gpr[inst.dst], bw);
          st.gpr[2] = 0; // High half (RDX) unmodeled -> UNVALIDATED if read
          st.gprDef[0] = off;
          st.gprDef[2] = off;
          st.flagKind = 0;
        }
        off = nextOff;
        break;
      }
      case XDEC_NEG: {
        if (inst.isMem) { out.status = CODEGEN_VAL_UNVALIDATED; out.retDefOff = off; return; }
        unsafe {
          st.gpr[inst.dst] = arena.mkUn(SOP_NEG, st.gpr[inst.dst], bw);
          st.gprDef[inst.dst] = off;
          st.flagKind = 0;
        }
        off = nextOff;
        break;
      }
      case XDEC_NOT: {
        if (inst.isMem) { out.status = CODEGEN_VAL_UNVALIDATED; out.retDefOff = off; return; }
        unsafe {
          st.gpr[inst.dst] = arena.mkUn(SOP_BITNOT, st.gpr[inst.dst], bw);
          st.gprDef[inst.dst] = off;
        }
        off = nextOff;
        break;
      }
      case XDEC_CDQ: {
        // Sign-extend RAX -> RDX:RAX (no symbolic change needed for idiv)
        off = nextOff;
        break;
      }
      case XDEC_IDIV: {
        unsafe {
          let num = st.gpr[0];
          let den = st.gpr[inst.dst];
          st.gpr[0] = arena.mkBin(SOP_SDIV, num, den, bw);
          st.gpr[2] = arena.mkBin(SOP_SREM, num, den, bw);
          st.gprDef[0] = off;
          st.gprDef[2] = off;
          st.flagKind = 0;
        }
        off = nextOff;
        break;
      }
      case XDEC_DIV: {
        unsafe {
          let num = st.gpr[0];
          let den = st.gpr[inst.dst];
          st.gpr[0] = arena.mkBin(SOP_UDIV, num, den, bw);
          st.gpr[2] = arena.mkBin(SOP_UREM, num, den, bw);
          st.gprDef[0] = off;
          st.gprDef[2] = off;
          st.flagKind = 0;
        }
        off = nextOff;
        break;
      }
      case XDEC_SETCC: {
        let cond = x64EvalFlagCond(arena, st, inst.extra);
        unsafe {
          st.gpr[inst.dst] = cond;
          st.gprDef[inst.dst] = off;
        }
        off = nextOff;
        break;
      }
      case XDEC_CMOVCC: {
        let cond = x64EvalFlagCond(arena, st, inst.extra);
        unsafe {
          st.gpr[inst.dst] = arena.mkSelect(cond, st.gpr[inst.src], st.gpr[inst.dst], bw);
          st.gprDef[inst.dst] = off;
        }
        off = nextOff;
        break;
      }
      case XDEC_SSE_MOV_XX: {
        unsafe {
          st.xmm[inst.dst] = st.xmm[inst.src];
          st.xmmDef[inst.dst] = st.xmmDef[inst.src];
        }
        off = nextOff;
        break;
      }
      case XDEC_SSE_MOV_XM: {
        let ro = st.memRelOff(inst.base, inst.disp);
        if (inst.idx != -1 || inst.isRip || ro == 0x7fffffff) {
          out.status = CODEGEN_VAL_UNVALIDATED;
          out.retDefOff = off;
          return;
        }
        unsafe {
          st.xmm[inst.dst] = st.getSlot(ro);
          st.xmmDef[inst.dst] = st.getSlotDef(ro);
        }
        off = nextOff;
        break;
      }
      case XDEC_SSE_MOV_MX: {
        let ro = st.memRelOff(inst.base, inst.disp);
        if (inst.idx != -1 || inst.isRip || ro == 0x7fffffff) {
          out.status = CODEGEN_VAL_UNVALIDATED;
          out.retDefOff = off;
          return;
        }
        unsafe { st.setSlot(ro, st.xmm[inst.src], st.xmmDef[inst.src]); }
        off = nextOff;
        break;
      }
      case XDEC_SSE_ALU_XX: {
        if (inst.isMem) { out.status = CODEGEN_VAL_UNVALIDATED; out.retDefOff = off; return; }
        unsafe {
          if (inst.extra == SOP_FSQRT || inst.extra == SOP_FTRUNC || inst.extra == SOP_FCEIL || inst.extra == SOP_FFLOOR || inst.extra == SOP_FNEAREST) {
            st.xmm[inst.dst] = arena.mkUn(inst.extra, st.xmm[inst.src], inst.width);
          } else {
            st.xmm[inst.dst] = arena.mkBin(inst.extra, st.xmm[inst.dst], st.xmm[inst.src], inst.width);
          }
          st.xmmDef[inst.dst] = off;
        }
        off = nextOff;
        break;
      }
      case XDEC_AVX_ALU: {
        if (inst.isMem) { out.status = CODEGEN_VAL_UNVALIDATED; out.retDefOff = off; return; }
        unsafe {
          st.xmm[inst.dst] = arena.mkBin(inst.extra, st.xmm[inst.src2], st.xmm[inst.src], inst.width);
          st.xmmDef[inst.dst] = off;
        }
        off = nextOff;
        break;
      }
      case XDEC_AVX_MOV: {
        if (!inst.isMem && (inst.extra == 0x6f || inst.extra == 0x10)) {
          unsafe {
            st.xmm[inst.dst] = st.xmm[inst.src];
            st.xmmDef[inst.dst] = st.xmmDef[inst.src];
          }
          off = nextOff;
          break;
        }
        out.status = CODEGEN_VAL_UNVALIDATED;
        out.retDefOff = off;
        return;
      }
      case XDEC_SSE_BIT_XX: {
        if (inst.isMem) { out.status = CODEGEN_VAL_UNVALIDATED; out.retDefOff = off; return; }
        unsafe {
          st.xmm[inst.dst] = arena.mkBin(inst.extra, st.xmm[inst.dst], st.xmm[inst.src], 128);
          st.xmmDef[inst.dst] = off;
        }
        off = nextOff;
        break;
      }
      case XDEC_MOV_XR: {
        unsafe {
          st.xmm[inst.dst] = arena.mkUn(SOP_BITCAST_I2F, st.gpr[inst.src], inst.width);
          st.xmmDef[inst.dst] = off;
        }
        off = nextOff;
        break;
      }
      case XDEC_MOV_RX: {
        unsafe {
          st.gpr[inst.dst] = arena.mkUn(SOP_BITCAST_F2I, st.xmm[inst.src], inst.width);
          st.gprDef[inst.dst] = off;
        }
        off = nextOff;
        break;
      }
      case XDEC_CVT_SD2SS: {
        unsafe {
          st.xmm[inst.dst] = arena.mkUn(SOP_FPTRUNC, st.xmm[inst.src], 32);
          st.xmmDef[inst.dst] = off;
        }
        off = nextOff;
        break;
      }
      case XDEC_CVT_SS2SD: {
        unsafe {
          st.xmm[inst.dst] = arena.mkUn(SOP_FPEXT, st.xmm[inst.src], 64);
          st.xmmDef[inst.dst] = off;
        }
        off = nextOff;
        break;
      }
      case XDEC_CVTSI2F: {
        unsafe {
          st.xmm[inst.dst] = arena.mkUn(SOP_SITOFP, st.gpr[inst.src], inst.width);
          st.xmmDef[inst.dst] = off;
        }
        off = nextOff;
        break;
      }
      case XDEC_CVTTF2SI: {
        unsafe {
          st.gpr[inst.dst] = arena.mkUn(SOP_FPTOSI, st.xmm[inst.src], inst.width);
          st.gprDef[inst.dst] = off;
        }
        off = nextOff;
        break;
      }
      case XDEC_UCOMI: {
        unsafe {
          st.flagKind = 3;
          st.flagL = st.xmm[inst.dst];
          st.flagR = st.xmm[inst.src];
          st.flagBits = inst.extra;
          st.flagDef = off;
        }
        off = nextOff;
        break;
      }
      case XDEC_JMP: {
        let tgt = inst.imm as i32;
        if (tgt <= off) {
          out.status = CODEGEN_VAL_UNVALIDATED;
          out.retDefOff = off;
          out.reason = "x64 loop back-edge" as u8*;
          return;
        }
        if (tgt >= codeLen) {
          // External jump (e.g., trap stub outside single-fn slice) — prune as trap path!
          out.status = 2;
          return;
        }
        off = tgt;
        break;
      }
      case XDEC_JCC: {
        let tgt = inst.imm as i32;
        if (tgt <= off) {
          out.status = CODEGEN_VAL_UNVALIDATED;
          out.retDefOff = off;
          out.reason = "x64 loop back-edge" as u8*;
          return;
        }
        let cond = x64EvalFlagCond(arena, st, inst.extra);
        let takenRes = new X64LiftRes();
        if (tgt >= codeLen) {
          // Guard jump to external trap stub (e.g. OVF_TRAP / div0 -> trapLbl).
          takenRes.status = 2;
        } else {
          let takenSt = st.clone();
          x64ExecPath(codePtr, codeLen, tgt, takenSt, arena, retIsFloat, retBits, visited, visitCount + 1, stepsLeft - 1, takenRes);
        }
        let fallRes = new X64LiftRes();
        let fallSt = st.clone();
        x64ExecPath(codePtr, codeLen, nextOff, fallSt, arena, retIsFloat, retBits, visited, visitCount + 1, stepsLeft - 1, fallRes);

        if (takenRes.status == 2 && fallRes.status == CODEGEN_VAL_PROVED) {
          out.status = CODEGEN_VAL_PROVED;
          out.retExpr = fallRes.retExpr;
          out.retDefOff = fallRes.retDefOff;
          return;
        }
        if (fallRes.status == 2 && takenRes.status == CODEGEN_VAL_PROVED) {
          out.status = CODEGEN_VAL_PROVED;
          out.retExpr = takenRes.retExpr;
          out.retDefOff = takenRes.retDefOff;
          return;
        }
        if (takenRes.status == CODEGEN_VAL_PROVED && fallRes.status == CODEGEN_VAL_PROVED) {
          if (arena.isUndef(cond)) {
            out.status = CODEGEN_VAL_UNVALIDATED;
            out.retDefOff = off;
            out.reason = "x64 indeterminate branch condition" as u8*;
            return;
          }
          out.status = CODEGEN_VAL_PROVED;
          out.retExpr = arena.mkSelect(cond, takenRes.retExpr, fallRes.retExpr, retBits);
          out.retDefOff = takenRes.retDefOff if takenRes.retDefOff > fallRes.retDefOff else fallRes.retDefOff;
          return;
        }
        // Propagate mismatch or unvalidated
        if (takenRes.status == CODEGEN_VAL_MISMATCH) {
          out.status = CODEGEN_VAL_MISMATCH;
          out.retDefOff = takenRes.retDefOff;
          out.reason = takenRes.reason;
          return;
        }
        if (fallRes.status == CODEGEN_VAL_MISMATCH) {
          out.status = CODEGEN_VAL_MISMATCH;
          out.retDefOff = fallRes.retDefOff;
          out.reason = fallRes.reason;
          return;
        }
        out.status = CODEGEN_VAL_UNVALIDATED;
        out.retDefOff = takenRes.retDefOff if takenRes.status == CODEGEN_VAL_UNVALIDATED else fallRes.retDefOff;
        out.reason = takenRes.reason if takenRes.status == CODEGEN_VAL_UNVALIDATED else fallRes.reason;
        return;
      }
      default:
        out.status = CODEGEN_VAL_UNVALIDATED;
        out.retDefOff = off;
        return;
    }
  }
  out.status = CODEGEN_VAL_UNVALIDATED;
  out.retDefOff = off;
  out.reason = "x64 instruction limit exceeded" as u8*;
}

function validateX64AgainstFunc(
  mod: MirModule,
  fn: MirFunc,
  codePtr: usize,
  codeLen: i32,
  baseFileOff: i32
): CodegenValResult {
  let arena = new SymValArena();
  let mirExpr = mirLiftFuncRetExpr(mod, fn, arena);
  if (mirExpr == -2) {
    return new CodegenValResult(CODEGEN_VAL_UNVALIDATED, -1, "mir function uses unsupported ops or loops" as u8*);
  }
  let retIsF = svMirTyIsFloat(mod, fn.retTy);
  let retBits = svMirTyBits(mod, fn.retTy);
  let entrySt = x64InitEntryState(mod, fn, arena);
  let liftRes = new X64LiftRes();
  unsafe {
    let vis = alloc(4) as i32*;
    x64ExecPath(codePtr, codeLen, 0, entrySt, arena, retIsF, retBits, vis, 0, 64, liftRes);
  }
  if (liftRes.status == CODEGEN_VAL_UNVALIDATED || liftRes.status == 2) {
    return new CodegenValResult(CODEGEN_VAL_UNVALIDATED, -1, liftRes.reason);
  }
  if (liftRes.status == CODEGEN_VAL_MISMATCH) {
    let foff = baseFileOff + (liftRes.retDefOff if liftRes.retDefOff >= 0 else 0);
    return new CodegenValResult(CODEGEN_VAL_MISMATCH, foff, liftRes.reason);
  }
  if (symExprEquiv(arena, mirExpr, liftRes.retExpr)) {
    return new CodegenValResult(CODEGEN_VAL_PROVED, -1, "proved x64 equivalence" as u8*);
  }
  let foff = baseFileOff + (liftRes.retDefOff if liftRes.retDefOff >= 0 else 0);
  return new CodegenValResult(CODEGEN_VAL_MISMATCH, foff, "x64 semantics disagree with MIR" as u8*);
}

// ─── Public API: validateX64Code ─────────────────────────────────────────────
export function validateX64Code(mod: MirModule, codePtr: usize, codeLen: i32): CodegenValResult {
  if (mod.fnCount <= 0) {
    return new CodegenValResult(CODEGEN_VAL_UNVALIDATED, -1, "empty MIR module" as u8*);
  }
  if (codePtr == 0 || codeLen <= 0) {
    return new CodegenValResult(CODEGEN_VAL_MISMATCH, 0, "empty x64 code buffer" as u8*);
  }
  if (mod.fnCount == 1) {
    let r = validateX64AgainstFunc(mod, mod.getFunc(0), codePtr, codeLen, 0);
    r.funcsChecked = 1;
    if (r.status == CODEGEN_VAL_PROVED) r.funcsProved = 1;
    else if (r.status == CODEGEN_VAL_UNVALIDATED) r.funcsUnvalidated = 1;
    else r.funcsMismatch = 1;
    return r;
  }
  let firstUnval: CodegenValResult? = null;
  let firstMismatch: CodegenValResult? = null;
  for (let i = 0; i < mod.fnCount; i += 1) {
    let r = validateX64AgainstFunc(mod, mod.getFunc(i), codePtr, codeLen, 0);
    if (r.status == CODEGEN_VAL_PROVED) {
      r.funcsChecked = 1;
      r.funcsProved = 1;
      return r;
    }
    if (r.status == CODEGEN_VAL_UNVALIDATED && firstUnval == null) firstUnval = r;
    if (r.status == CODEGEN_VAL_MISMATCH && firstMismatch == null) firstMismatch = r;
  }
  if (firstMismatch != null) {
    firstMismatch.funcsChecked = 1;
    firstMismatch.funcsMismatch = 1;
    return firstMismatch;
  }
  if (firstUnval != null) {
    firstUnval.funcsChecked = 1;
    firstUnval.funcsUnvalidated = 1;
    return firstUnval;
  }
  return new CodegenValResult(CODEGEN_VAL_UNVALIDATED, -1, "no matching function" as u8*);
}

// ─── ELF64 Parser & validateX64ElfBytes ──────────────────────────────────────
function cstrEqBytes(aPtr: usize, bPtr: usize, bLen: i32): bool {
  unsafe {
    let a = aPtr as u8*;
    let b = bPtr as u8*;
    for (let i = 0; i < bLen; i += 1) {
      if (a[i] != b[i]) return false;
    }
    return a[bLen] == 0u8;
  }
}

function elf64ReadU16(base: usize, off: i32): i32 {
  return rdU16LE(base, off);
}

function elf64ReadU32(base: usize, off: i32): i32 {
  return rdI32LE(base, off);
}

function elf64ReadU64(base: usize, off: i32): i64 {
  return rdI64LE(base, off);
}

function findFnEndOffset(codePtr: usize, maxLen: i32, startOff: i32): i32 {
  let maxEnd = startOff;
  let off = startOff;
  let inst = new X64DecInst();
  let steps = 0;
  while (off < maxLen && steps < 512) {
    steps += 1;
    if (!decodeX64Inst(codePtr, maxLen, off, inst)) break;
    let nextOff = off + inst.len;
    if (inst.kind == XDEC_JMP || inst.kind == XDEC_JCC) {
      let tgt = inst.imm as i32;
      if (tgt >= startOff && tgt < maxLen && tgt > maxEnd) maxEnd = tgt;
    }
    if (inst.kind == XDEC_RET && off >= maxEnd) return nextOff;
    if (inst.kind == XDEC_UD2 && off >= maxEnd) return nextOff;
    off = nextOff;
  }
  return maxLen;
}

function x64BytesMatchSlice(ptr: usize, off: i32, patPtr: usize, patLen: i32): bool {
  unsafe {
    let p = ptr as u8*;
    let q = patPtr as u8*;
    for (let i = 0; i < patLen; i += 1) {
      if (p[off + i] != q[i]) return false;
    }
  }
  return true;
}

function x64EqLit(ptr: usize, off: i32, lit: u8*, litLen: i32): bool {
  return x64BytesMatchSlice(ptr, off, lit as usize, litLen);
}

function alignUp16(v: i32): i32 {
  let r = v & 15;
  return v if r == 0 else v + (16 - r);
}

function findExeFirstFuncOff(elfBase: usize, textFileOff: i32, textEndOff: i32): i32 {
  // In x64-mir.ms ET_EXEC layout, runtime stubs emit `mov eax, 10 (SYS_MPROTECT); syscall`
  // twice: first in __ms_init(), second in __ms_bump_grow() (the final stub immediately
  // before emitFunction(0)). Advance to the `ret` (0xc3) closing __ms_bump_grow and align16.
  unsafe {
    let p = elfBase as u8*;
    let limit = textEndOff - 8;
    let found = -1;
    let hits = 0;
    for (let i = textFileOff; i < limit; i += 1) {
      if (
        p[i] == 0xb8u8 && p[i + 1] == 0x0au8 && p[i + 2] == 0x00u8 &&
        p[i + 3] == 0x00u8 && p[i + 4] == 0x00u8 && p[i + 5] == 0x0fu8 && p[i + 6] == 0x05u8
      ) {
        hits += 1;
        found = i;
        if (hits == 2) break;
      }
    }
    if (found >= 0) {
      let j = found + 7;
      while (j < textEndOff && p[j] != 0xc3u8) j += 1;
      if (j < textEndOff) return alignUp16(j + 1);
    }
  }
  return -1;
}

export function validateX64ElfBytes(mod: MirModule, elfBuf: ByteBuffer): CodegenValResult {
  let len = elfBuf.len as i32;
  let base = elfBuf.data as usize;
  if (base == 0 || len < 64) {
    return new CodegenValResult(CODEGEN_VAL_MISMATCH, 0, "ELF64 buffer too small" as u8*);
  }
  // Check ELF magic: 0x7f 'E' 'L' 'F' class=2 (64-bit) data=1 (LE)
  if (
    rdU8(base, 0) != 0x7f || rdU8(base, 1) != 69 || rdU8(base, 2) != 76 || rdU8(base, 3) != 70 ||
    rdU8(base, 4) != 2 || rdU8(base, 5) != 1
  ) {
    return new CodegenValResult(CODEGEN_VAL_MISMATCH, 0, "invalid ELF64 header" as u8*);
  }
  let eType = elf64ReadU16(base, 16);
  let eMachine = elf64ReadU16(base, 18);
  if (eMachine != 62) {
    return new CodegenValResult(CODEGEN_VAL_MISMATCH, 18, "ELF64 machine is not EM_X86_64" as u8*);
  }
  let eEntry = elf64ReadU64(base, 24);
  let ePhoff = elf64ReadU64(base, 32) as i32;
  let eShoff = elf64ReadU64(base, 40) as i32;
  let ePhentsize = elf64ReadU16(base, 54);
  let ePhnum = elf64ReadU16(base, 56);
  let eShentsize = elf64ReadU16(base, 58);
  let eShnum = elf64ReadU16(base, 60);
  let eShstrndx = elf64ReadU16(base, 62);

  // Case 1: ELF64 with section headers (ET_REL or linked ET_EXEC with .symtab)
  if (eShoff > 0 && eShnum > 0 && eShentsize >= 64 && eShoff + eShnum * eShentsize <= len) {
    let shstrOff = 0;
    if (eShstrndx > 0 && eShstrndx < eShnum) {
      let shs = eShoff + eShstrndx * eShentsize;
      shstrOff = elf64ReadU64(base, shs + 24) as i32;
    }
    let textOff = -1;
    let textSize = 0;
    let textShndx = -1;
    let symOff = -1;
    let symSize = 0;
    let symEnt = 24;
    let strOff = -1;
    for (let si = 0; si < eShnum; si += 1) {
      let sh = eShoff + si * eShentsize;
      let shName = elf64ReadU32(base, sh);
      let shType = elf64ReadU32(base, sh + 4);
      let shOffset = elf64ReadU64(base, sh + 24) as i32;
      let shSize = elf64ReadU64(base, sh + 32) as i32;
      let shEnt = elf64ReadU64(base, sh + 56) as i32;
      if (shType == 1 && shstrOff > 0 && shstrOff + shName < len) {
        if (x64EqLit(base, shstrOff + shName, ".text" as u8*, 5) && rdU8(base, shstrOff + shName + 5) == 0) {
          textOff = shOffset;
          textSize = shSize;
          textShndx = si;
        }
      } else if (shType == 2) {
        symOff = shOffset;
        symSize = shSize;
        if (shEnt >= 24) symEnt = shEnt;
      } else if (shType == 3 && si != eShstrndx) {
        strOff = shOffset;
      }
    }
    if (textOff < 0 || textOff + textSize > len) {
      return new CodegenValResult(CODEGEN_VAL_MISMATCH, 0, "ELF64 missing valid .text section" as u8*);
    }

    let agg = new CodegenValResult(CODEGEN_VAL_PROVED, -1, "proved x64 ELF equivalence" as u8*);
    if (symOff >= 0 && strOff >= 0 && symSize >= symEnt) {
      let symCount = symSize / symEnt;
      for (let fi = 0; fi < mod.fnCount; fi += 1) {
        let fn = mod.getFunc(fi);
        if (fn.linkage == LINK_IMPORT || fn.linkage == LINK_EXTERN_C) continue;
        let foundOff = -1;
        let foundSz = 0;
        for (let si = 0; si < symCount; si += 1) {
          let sym = symOff + si * symEnt;
          let stName = elf64ReadU32(base, sym);
          let stInfo = rdU8(base, sym + 4);
          let stShndx = elf64ReadU16(base, sym + 6);
          let stVal = elf64ReadU64(base, sym + 8) as i32;
          let stSize = elf64ReadU64(base, sym + 16) as i32;
          if ((stInfo & 0x0f) == 2 && stShndx == textShndx && stName > 0 && strOff + stName < len) {
            if (cstrEqBytes(base + ((strOff + stName) as usize), fn.namePtr, fn.nameLen)) {
              foundOff = stVal;
              foundSz = stSize;
              break;
            }
          }
        }
        if (foundOff >= 0 && foundOff + foundSz <= textSize && foundSz > 0) {
          let r = validateX64AgainstFunc(mod, fn, base + ((textOff + foundOff) as usize), foundSz, textOff + foundOff);
          agg.funcsChecked += 1;
          if (r.status == CODEGEN_VAL_PROVED) agg.funcsProved += 1;
          else if (r.status == CODEGEN_VAL_UNVALIDATED) agg.funcsUnvalidated += 1;
          else {
            agg.funcsMismatch += 1;
            agg.status = CODEGEN_VAL_MISMATCH;
            agg.faultOffset = r.faultOffset;
            agg.reason = r.reason;
            return agg;
          }
        }
      }
      if (agg.funcsChecked > 0) {
        if (agg.funcsProved == 0 && agg.funcsUnvalidated > 0) agg.status = CODEGEN_VAL_UNVALIDATED;
        else if (agg.funcsUnvalidated > 0) agg.status = CODEGEN_VAL_UNVALIDATED;
        return agg;
      }
    }
    return validateX64Code(mod, base + (textOff as usize), textSize);
  }

  // Case 2: ET_EXEC with PT_LOAD RX and e_entry (no section headers, emitted by emitElfX64Bytes)
  if (eType == 2 && ePhoff > 0 && ePhnum > 0 && ePhentsize >= 56 && ePhoff + ePhnum * ePhentsize <= len) {
    let rxOff = -1;
    let rxVaddr: i64 = 0 as i64;
    let rxSize = 0;
    for (let pi = 0; pi < ePhnum; pi += 1) {
      let ph = ePhoff + pi * ePhentsize;
      let pType = elf64ReadU32(base, ph);
      let pFlags = elf64ReadU32(base, ph + 4);
      if (pType == 1 && (pFlags & 1) != 0) {
        rxOff = elf64ReadU64(base, ph + 8) as i32;
        rxVaddr = elf64ReadU64(base, ph + 16);
        rxSize = elf64ReadU64(base, ph + 32) as i32;
        break;
      }
    }
    if (rxOff < 0 || rxOff + rxSize > len) {
      return new CodegenValResult(CODEGEN_VAL_MISMATCH, 0, "ELF64 missing executable PT_LOAD" as u8*);
    }
    let entryFileOff = rxOff + ((eEntry - rxVaddr) as i32);
    if (entryFileOff < rxOff || entryFileOff >= rxOff + rxSize) {
      return new CodegenValResult(CODEGEN_VAL_MISMATCH, 24, "ELF64 e_entry outside executable segment" as u8*);
    }

    // Strategy A: Find user function start right after __ms_bump_grow stub.
    let fnStart = findExeFirstFuncOff(base, entryFileOff, rxOff + rxSize);
    if (fnStart < 0) {
      // Strategy B: Follow call targets inside e_entry stub (skipping first call to __ms_init).
      let callCount = 0;
      let scan = entryFileOff;
      let inst = new X64DecInst();
      let foundTgt = -1;
      let scSteps = 0;
      while (scan < rxOff + rxSize && scSteps < 64) {
        scSteps += 1;
        if (!decodeX64Inst(base, rxOff + rxSize, scan, inst)) break;
        if (inst.kind == XDEC_CALL) {
          callCount += 1;
          if (callCount == 2) { foundTgt = inst.imm as i32; break; }
        }
        if (inst.kind == XDEC_UD2 || inst.kind == XDEC_RET) break;
        scan += inst.len;
      }
      if (foundTgt < 0) {
        return new CodegenValResult(CODEGEN_VAL_UNVALIDATED, -1, "ELF64 entry stub layout unrecognized" as u8*);
      }
      fnStart = foundTgt;
    }

    // Walk emitted functions in module order (16-byte aligned boundaries).
    let agg = new CodegenValResult(CODEGEN_VAL_PROVED, -1, "proved x64 ELF64 ET_EXEC equivalence" as u8*);
    let cur = fnStart;
    for (let fi = 0; fi < mod.fnCount; fi += 1) {
      let fn = mod.getFunc(fi);
      if (fn.linkage == LINK_IMPORT || fn.linkage == LINK_EXTERN_C) continue;
      if (cur >= rxOff + rxSize) {
        return new CodegenValResult(CODEGEN_VAL_UNVALIDATED, -1, "ELF64 .text ended before all functions" as u8*);
      }
      let fnMax = rxOff + rxSize - cur;
      let r = validateX64AgainstFunc(mod, fn, base + (cur as usize), fnMax, cur);
      agg.funcsChecked += 1;
      if (r.status == CODEGEN_VAL_PROVED) agg.funcsProved += 1;
      else if (r.status == CODEGEN_VAL_UNVALIDATED) agg.funcsUnvalidated += 1;
      else {
        agg.funcsMismatch += 1;
        agg.status = CODEGEN_VAL_MISMATCH;
        agg.faultOffset = r.faultOffset;
        agg.reason = r.reason;
        return agg;
      }
      let fnEnd = findFnEndOffset(base, rxOff + rxSize, cur);
      cur = alignUp16(fnEnd);
    }
    if (agg.funcsChecked == 0) {
      return new CodegenValResult(CODEGEN_VAL_UNVALIDATED, -1, "no defined functions in module" as u8*);
    }
    if (agg.funcsUnvalidated > 0) agg.status = CODEGEN_VAL_UNVALIDATED;
    return agg;
  }

  return new CodegenValResult(CODEGEN_VAL_UNVALIDATED, -1, "unsupported ELF64 file type" as u8*);
}

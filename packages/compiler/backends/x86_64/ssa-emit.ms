// SPDX-License-Identifier: AGPL-3.0-or-later
// Target-aware x86-64 Instruction Selection and Machine Code Emitter for SSA IR.
import { scratchAlloc as alloc } from "../../stage0/arena";
import { Buf } from "../../src/buf";
import {
  TY_BOOL,
  TY_F32,
  TY_F64,
  TY_I16,
  TY_I32,
  TY_I64,
  TY_I8,
  TY_STRUCT_BASE,
  TY_U16,
  TY_U32,
  TY_U64,
  TY_U8,
  TY_USIZE,
  TY_VOID,
  isPtrType,
} from "../../stage0/checker";
import {
  BUILTIN_HOST_EPRINT,
  BUILTIN_HOST_EXIT,
  BUILTIN_HOST_PRINT,
  BUILTIN_HOST_TIME_NS,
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
  OP_SEXT,
  OP_SHL,
  OP_SREM,
  OP_STORE,
  OP_STORE_GLOBAL,
  OP_STR_ADDR,
  OP_SUB,
  OP_VEC_ADD,
  OP_VEC_FMA,
  OP_VEC_HADD,
  OP_VEC_LOAD,
  OP_VEC_MAX,
  OP_VEC_MIN,
  OP_VEC_MUL,
  OP_VEC_SPLAT,
  OP_VEC_STORE,
  OP_VEC_SUB,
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
  VF_VEC4,
  VF_VEC8,
  ssaBlockPtr,
  ssaInstPtr,
} from "../../src/ir/ssa-ir";
import {
  ABI_SYSV,
  ABI_WIN64,
  XState,
  addFixup,
  addStrFixup,
  xByte,
  xLen,
  xPatch32,
  xU16,
  xU32,
  xU64,
} from "./codegen";
import { LOC_REMAT, RegAllocResult } from "../../src/ir/ssa-regalloc";

const GPR_RAX: i32 = 0;
const GPR_RCX: i32 = 1;
const GPR_RDX: i32 = 2;
const GPR_RBX: i32 = 3;
const GPR_RSP: i32 = 4;
const GPR_RBP: i32 = 5;
const GPR_RSI: i32 = 6;
const GPR_RDI: i32 = 7;
const GPR_R8: i32 = 8;
const GPR_R9: i32 = 9;
const GPR_R10: i32 = 10;
const GPR_R11: i32 = 11;
const GPR_R12: i32 = 12;
const GPR_R13: i32 = 13;
const GPR_R14: i32 = 14;
const GPR_R15: i32 = 15;

const XMM14: i32 = 14;
const XMM15: i32 = 15;

const LOC_XMM_BASE: i32 = 16;
const LOC_SPILL_BASE: i32 = 32;
const LOC_REMAT_ENC: i32 = -2;
const VF_VEC4: i32 = 32;

struct EmitCtx {
  st: XState;
  b: Buf;
  f: SsaFunc;
  ra: RegAllocResult;
  hasFrame: i32;
  preserveAll: i32;
  pushedGprCount: i32;
  pushedGprs: ptr<i32>;
  savedXmmCount: i32;
  savedXmms: ptr<i32>;
  subBytes: i32;
  spillBaseOff: i32;
  xmmSaveBaseOff: i32;
  blkOffsets: ptr<i32>;
  jmpPatches: ptr<i32>;
  jmpTargets: ptr<i32>;
  jmpPatchCount: i32;
  jmpPatchCap: i32;
  pcDst: ptr<i32>;
  pcSrc: ptr<i32>;
  pcIsVec: ptr<i32>;
  pcCap: i32;
  instFused: ptr<i32>;
  blkFusedInst: ptr<i32>;
}

// ---------- Low-level x86-64 ModRM / SIB / REX Encoders ----------

@unsafe
function emitRex(b: Buf, w: i32, r: i32, x: i32, rm: i32, forceRex: bool): void {
  let rex: i32 = 0x40;
  if (w != 0) rex = rex | 8;
  if (r >= 8) rex = rex | 4;
  if (x >= 8) rex = rex | 2;
  if (rm >= 8) rex = rex | 1;
  if (rex != 0x40 || forceRex) {
    xByte(b, rex);
  }
}

@unsafe
function emitModRmReg(b: Buf, reg: i32, rm: i32): void {
  xByte(b, 0xc0 | ((reg & 7) << 3) | (rm & 7));
}

@unsafe
function emitModRmMem(b: Buf, regField: i32, base: i32, idx: i32, scale: i32, disp: i32): void {
  let reg7: i32 = regField & 7;
  let base7: i32 = base & 7;
  let modBits: i32 = 2;
  if (disp == 0 && base7 != 5) {
    modBits = 0;
  } else if (disp >= -128 && disp <= 127) {
    modBits = 1;
  }

  if (idx < 0) {
    xByte(b, (modBits << 6) | (reg7 << 3) | base7);
    if (base7 == 4) {
      xByte(b, 0x24);
    }
  } else {
    let idx7: i32 = idx & 7;
    let ss: i32 = 0;
    if (scale == 8) ss = 3;
    else if (scale == 4) ss = 2;
    else if (scale == 2) ss = 1;
    xByte(b, (modBits << 6) | (reg7 << 3) | 4);
    xByte(b, (ss << 6) | (idx7 << 3) | base7);
  }

  if (modBits == 1) {
    xByte(b, disp & 255);
  } else if (modBits == 2) {
    xU32(b, disp);
  }
}

@unsafe
function emitRipRel32(b: Buf, regField: i32): i32 {
  xByte(b, ((regField & 7) << 3) | 5);
  let pOff: i32 = xLen(b);
  xU32(b, 0);
  return pOff;
}

@unsafe
function emitPushGpr(b: Buf, r: i32): void {
  if (r >= 8) xByte(b, 0x41);
  xByte(b, 0x50 + (r & 7));
}

@unsafe
function emitPopGpr(b: Buf, r: i32): void {
  if (r >= 8) xByte(b, 0x41);
  xByte(b, 0x58 + (r & 7));
}

@unsafe
function emitLea(b: Buf, dst: i32, base: i32, idx: i32, scale: i32, disp: i32): void {
  emitRex(b, 1, dst, idx if idx >= 0 else 0, base, false);
  xByte(b, 0x8d);
  emitModRmMem(b, dst, base, idx, scale, disp);
}

@unsafe
function emitMovRR(b: Buf, dst: i32, src: i32): void {
  if (dst == src) return;
  emitRex(b, 1, src, 0, dst, false);
  xByte(b, 0x89);
  emitModRmReg(b, src, dst);
}

@unsafe
function emitMovR32R32(b: Buf, dst: i32, src: i32): void {
  emitRex(b, 0, src, 0, dst, false);
  xByte(b, 0x89);
  emitModRmReg(b, src, dst);
}

@unsafe
function emitMovRM(b: Buf, dst: i32, base: i32, idx: i32, scale: i32, disp: i32): void {
  emitRex(b, 1, dst, idx if idx >= 0 else 0, base, false);
  xByte(b, 0x8b);
  emitModRmMem(b, dst, base, idx, scale, disp);
}

@unsafe
function emitMovMR(b: Buf, base: i32, idx: i32, scale: i32, disp: i32, src: i32): void {
  emitRex(b, 1, src, idx if idx >= 0 else 0, base, false);
  xByte(b, 0x89);
  emitModRmMem(b, src, base, idx, scale, disp);
}

@unsafe
function emitMovR32M(b: Buf, dst: i32, base: i32, idx: i32, scale: i32, disp: i32): void {
  emitRex(b, 0, dst, idx if idx >= 0 else 0, base, false);
  xByte(b, 0x8b);
  emitModRmMem(b, dst, base, idx, scale, disp);
}

@unsafe
function emitMovMR32(b: Buf, base: i32, idx: i32, scale: i32, disp: i32, src: i32): void {
  emitRex(b, 0, src, idx if idx >= 0 else 0, base, false);
  xByte(b, 0x89);
  emitModRmMem(b, src, base, idx, scale, disp);
}

@unsafe
function emitMovsxdRM(b: Buf, dst: i32, base: i32, idx: i32, scale: i32, disp: i32): void {
  emitRex(b, 1, dst, idx if idx >= 0 else 0, base, false);
  xByte(b, 0x63);
  emitModRmMem(b, dst, base, idx, scale, disp);
}

@unsafe
function emitMovzxR32M8(b: Buf, dst: i32, base: i32, idx: i32, scale: i32, disp: i32): void {
  emitRex(b, 0, dst, idx if idx >= 0 else 0, base, false);
  xByte(b, 0x0f);
  xByte(b, 0xb6);
  emitModRmMem(b, dst, base, idx, scale, disp);
}

@unsafe
function emitMovsxR64M8(b: Buf, dst: i32, base: i32, idx: i32, scale: i32, disp: i32): void {
  emitRex(b, 1, dst, idx if idx >= 0 else 0, base, false);
  xByte(b, 0x0f);
  xByte(b, 0xbe);
  emitModRmMem(b, dst, base, idx, scale, disp);
}

@unsafe
function emitMovzxR32M16(b: Buf, dst: i32, base: i32, idx: i32, scale: i32, disp: i32): void {
  emitRex(b, 0, dst, idx if idx >= 0 else 0, base, false);
  xByte(b, 0x0f);
  xByte(b, 0xb7);
  emitModRmMem(b, dst, base, idx, scale, disp);
}

@unsafe
function emitMovsxR64M16(b: Buf, dst: i32, base: i32, idx: i32, scale: i32, disp: i32): void {
  emitRex(b, 1, dst, idx if idx >= 0 else 0, base, false);
  xByte(b, 0x0f);
  xByte(b, 0xbf);
  emitModRmMem(b, dst, base, idx, scale, disp);
}

@unsafe
function emitMovMR8(b: Buf, base: i32, idx: i32, scale: i32, disp: i32, src: i32): void {
  emitRex(b, 0, src, idx if idx >= 0 else 0, base, src >= 4);
  xByte(b, 0x88);
  emitModRmMem(b, src, base, idx, scale, disp);
}

@unsafe
function emitMovMR16(b: Buf, base: i32, idx: i32, scale: i32, disp: i32, src: i32): void {
  xByte(b, 0x66);
  emitRex(b, 0, src, idx if idx >= 0 else 0, base, false);
  xByte(b, 0x89);
  emitModRmMem(b, src, base, idx, scale, disp);
}

@unsafe
function emitMovMImm8(b: Buf, base: i32, idx: i32, scale: i32, disp: i32, imm: i32): void {
  emitRex(b, 0, 0, idx if idx >= 0 else 0, base, false);
  xByte(b, 0xc6);
  emitModRmMem(b, 0, base, idx, scale, disp);
  xByte(b, imm & 255);
}

@unsafe
function emitMovMImm16(b: Buf, base: i32, idx: i32, scale: i32, disp: i32, imm: i32): void {
  xByte(b, 0x66);
  emitRex(b, 0, 0, idx if idx >= 0 else 0, base, false);
  xByte(b, 0xc7);
  emitModRmMem(b, 0, base, idx, scale, disp);
  xU16(b, imm & 65535);
}

@unsafe
function emitMovMImm32(b: Buf, base: i32, idx: i32, scale: i32, disp: i32, imm: i32): void {
  emitRex(b, 0, 0, idx if idx >= 0 else 0, base, false);
  xByte(b, 0xc7);
  emitModRmMem(b, 0, base, idx, scale, disp);
  xU32(b, imm);
}

@unsafe
function emitMovMImm64(b: Buf, base: i32, idx: i32, scale: i32, disp: i32, imm32: i32): void {
  emitRex(b, 1, 0, idx if idx >= 0 else 0, base, false);
  xByte(b, 0xc7);
  emitModRmMem(b, 0, base, idx, scale, disp);
  xU32(b, imm32);
}

@unsafe
function emitXorR32Self(b: Buf, r: i32): void {
  emitRex(b, 0, r, 0, r, false);
  xByte(b, 0x31);
  emitModRmReg(b, r, r);
}

@unsafe
function fitsImm32(v: i64): bool {
  let minI32: i64 = (0i64) - ((1i64) << (31i64));
  let maxI32: i64 = ((1i64) << (31i64)) - (1i64);
  return v >= minI32 && v <= maxI32;
}

@unsafe
function fitsImm8(v: i64): bool {
  return v >= (-128i64) && v <= (127i64);
}

@unsafe
function emitMovImm64(b: Buf, dst: i32, imm: i64): void {
  if (imm == (0i64)) {
    emitXorR32Self(b, dst);
    return;
  }
  let maxI32: i64 = ((1i64) << (31i64)) - (1i64);
  if (imm > (0i64) && imm <= maxI32) {
    if (dst >= 8) xByte(b, 0x41);
    xByte(b, 0xb8 + (dst & 7));
    xU32(b, imm as i32);
    return;
  }
  if (fitsImm32(imm)) {
    emitRex(b, 1, 0, 0, dst, false);
    xByte(b, 0xc7);
    emitModRmReg(b, 0, dst);
    xU32(b, imm as i32);
    return;
  }
  emitRex(b, 1, 0, 0, dst, false);
  xByte(b, 0xb8 + (dst & 7));
  xU64(b, imm as i32, (imm >> (32i64)) as i32);
}

// Materializes an immediate into dst without modifying RFLAGS (uses mov r32, 0 instead of xor r32, r32).
@unsafe
function emitMovImm64KeepFlags(b: Buf, dst: i32, imm: i64): void {
  let maxI32: i64 = ((1i64) << (31i64)) - (1i64);
  if (imm >= (0i64) && imm <= maxI32) {
    if (dst >= 8) xByte(b, 0x41);
    xByte(b, 0xb8 + (dst & 7));
    xU32(b, imm as i32);
    return;
  }
  emitMovImm64(b, dst, imm);
}

// ALU opcodes: opReadMem is opcode for `op r, r/m`, opExt is ModRM /ext for imm
@unsafe
function aluReadOpcode(op: i32): i32 {
  if (op == OP_ADD) return 0x03;
  if (op == OP_OR) return 0x0b;
  if (op == OP_AND) return 0x23;
  if (op == OP_SUB) return 0x2b;
  return 0x33; // OP_XOR
}

@unsafe
function aluImmExt(op: i32): i32 {
  if (op == OP_ADD) return 0;
  if (op == OP_OR) return 1;
  if (op == OP_AND) return 4;
  if (op == OP_SUB) return 5;
  return 6; // OP_XOR
}

@unsafe
function emitAluRR(b: Buf, op: i32, dst: i32, src: i32): void {
  emitRex(b, 1, dst, 0, src, false);
  xByte(b, aluReadOpcode(op));
  emitModRmReg(b, dst, src);
}

@unsafe
function emitAluRM(b: Buf, op: i32, dst: i32, base: i32, disp: i32): void {
  emitRex(b, 1, dst, 0, base, false);
  xByte(b, aluReadOpcode(op));
  emitModRmMem(b, dst, base, -1, 1, disp);
}

@unsafe
function emitAluRImm(b: Buf, op: i32, dst: i32, imm: i64): void {
  let ext: i32 = aluImmExt(op);
  emitRex(b, 1, 0, 0, dst, false);
  if (fitsImm8(imm)) {
    xByte(b, 0x83);
    emitModRmReg(b, ext, dst);
    xByte(b, (imm as i32) & 255);
  } else {
    xByte(b, 0x81);
    emitModRmReg(b, ext, dst);
    xU32(b, imm as i32);
  }
}

@unsafe
function emitCmpRR(b: Buf, is64: i32, lhs: i32, rhs: i32): void {
  emitRex(b, is64, lhs, 0, rhs, false);
  xByte(b, 0x3b);
  emitModRmReg(b, lhs, rhs);
}

@unsafe
function emitCmpRM(b: Buf, is64: i32, lhs: i32, base: i32, disp: i32): void {
  emitRex(b, is64, lhs, 0, base, false);
  xByte(b, 0x3b);
  emitModRmMem(b, lhs, base, -1, 1, disp);
}

@unsafe
function emitCmpMR(b: Buf, is64: i32, base: i32, disp: i32, rhs: i32): void {
  emitRex(b, is64, rhs, 0, base, false);
  xByte(b, 0x39);
  emitModRmMem(b, rhs, base, -1, 1, disp);
}

@unsafe
function emitCmpRImm(b: Buf, is64: i32, lhs: i32, imm: i64): void {
  emitRex(b, is64, 0, 0, lhs, false);
  if (fitsImm8(imm)) {
    xByte(b, 0x83);
    emitModRmReg(b, 7, lhs);
    xByte(b, (imm as i32) & 255);
  } else {
    xByte(b, 0x81);
    emitModRmReg(b, 7, lhs);
    xU32(b, imm as i32);
  }
}

@unsafe
function emitCmpMImm(b: Buf, is64: i32, base: i32, disp: i32, imm: i64): void {
  emitRex(b, is64, 0, 0, base, false);
  if (fitsImm8(imm)) {
    xByte(b, 0x83);
    emitModRmMem(b, 7, base, -1, 1, disp);
    xByte(b, (imm as i32) & 255);
  } else {
    xByte(b, 0x81);
    emitModRmMem(b, 7, base, -1, 1, disp);
    xU32(b, imm as i32);
  }
}

@unsafe
function emitImulRR(b: Buf, is64: i32, dst: i32, src: i32): void {
  emitRex(b, is64, dst, 0, src, false);
  xByte(b, 0x0f);
  xByte(b, 0xaf);
  emitModRmReg(b, dst, src);
}

@unsafe
function emitImulRM(b: Buf, is64: i32, dst: i32, base: i32, disp: i32): void {
  emitRex(b, is64, dst, 0, base, false);
  xByte(b, 0x0f);
  xByte(b, 0xaf);
  emitModRmMem(b, dst, base, -1, 1, disp);
}

@unsafe
function emitImulRRI(b: Buf, is64: i32, dst: i32, src: i32, imm: i64): void {
  emitRex(b, is64, dst, 0, src, false);
  if (fitsImm8(imm)) {
    xByte(b, 0x6b);
    emitModRmReg(b, dst, src);
    xByte(b, (imm as i32) & 255);
  } else {
    xByte(b, 0x69);
    emitModRmReg(b, dst, src);
    xU32(b, imm as i32);
  }
}

@unsafe
function emitImulRMI(b: Buf, is64: i32, dst: i32, base: i32, disp: i32, imm: i64): void {
  emitRex(b, is64, dst, 0, base, false);
  if (fitsImm8(imm)) {
    xByte(b, 0x6b);
    emitModRmMem(b, dst, base, -1, 1, disp);
    xByte(b, (imm as i32) & 255);
  } else {
    xByte(b, 0x69);
    emitModRmMem(b, dst, base, -1, 1, disp);
    xU32(b, imm as i32);
  }
}

@unsafe
function emitShiftImm(b: Buf, is64: i32, isSar: bool, dst: i32, imm: i32): void {
  emitRex(b, is64, 0, 0, dst, false);
  xByte(b, 0xc1);
  emitModRmReg(b, 7 if isSar else 4, dst);
  xByte(b, imm & 63);
}

@unsafe
function emitShiftCl(b: Buf, is64: i32, isSar: bool, dst: i32): void {
  emitRex(b, is64, 0, 0, dst, false);
  xByte(b, 0xd3);
  emitModRmReg(b, 7 if isSar else 4, dst);
}

@unsafe
function emitUnaryF7(b: Buf, is64: i32, ext: i32, dst: i32): void {
  emitRex(b, is64, 0, 0, dst, false);
  xByte(b, 0xf7);
  emitModRmReg(b, ext, dst);
}

@unsafe
function emitTestRR(b: Buf, is64: i32, r1: i32, r2: i32): void {
  emitRex(b, is64, r1, 0, r2, false);
  xByte(b, 0x85);
  emitModRmReg(b, r1, r2);
}

@unsafe
function emitSetccR8(b: Buf, ccByte: i32, dst: i32): void {
  emitRex(b, 0, 0, 0, dst, dst >= 4);
  xByte(b, 0x0f);
  xByte(b, ccByte);
  emitModRmReg(b, 0, dst);
}

@unsafe
function emitMovzxR64R8(b: Buf, dst: i32, src: i32): void {
  emitRex(b, 1, dst, 0, src, false);
  xByte(b, 0x0f);
  xByte(b, 0xb6);
  emitModRmReg(b, dst, src);
}

@unsafe
function emitCmovccRR(b: Buf, cmovByte: i32, dst: i32, src: i32): void {
  emitRex(b, 1, dst, 0, src, false);
  xByte(b, 0x0f);
  xByte(b, cmovByte);
  emitModRmReg(b, dst, src);
}

@unsafe
function emitCmovccRM(b: Buf, cmovByte: i32, dst: i32, base: i32, disp: i32): void {
  emitRex(b, 1, dst, 0, base, false);
  xByte(b, 0x0f);
  xByte(b, cmovByte);
  emitModRmMem(b, dst, base, -1, 1, disp);
}

// ---------- SSE2 XMM Encoders ----------

@unsafe
function emitXorpdRR(b: Buf, dst: i32, src: i32): void {
  xByte(b, 0x66);
  emitRex(b, 0, dst, 0, src, false);
  xByte(b, 0x0f);
  xByte(b, 0x57);
  emitModRmReg(b, dst, src);
}

@unsafe
function emitMovapdRR(b: Buf, dst: i32, src: i32): void {
  if (dst == src) return;
  xByte(b, 0x66);
  emitRex(b, 0, dst, 0, src, false);
  xByte(b, 0x0f);
  xByte(b, 0x28);
  emitModRmReg(b, dst, src);
}

@unsafe
function emitMovsdRR(b: Buf, dst: i32, src: i32): void {
  if (dst == src) return;
  xByte(b, 0xf2);
  emitRex(b, 0, dst, 0, src, false);
  xByte(b, 0x0f);
  xByte(b, 0x10);
  emitModRmReg(b, dst, src);
}

@unsafe
function emitMovsdRM(b: Buf, dst: i32, base: i32, idx: i32, scale: i32, disp: i32): void {
  xByte(b, 0xf2);
  emitRex(b, 0, dst, idx if idx >= 0 else 0, base, false);
  xByte(b, 0x0f);
  xByte(b, 0x10);
  emitModRmMem(b, dst, base, idx, scale, disp);
}

@unsafe
function emitMovsdMR(b: Buf, base: i32, idx: i32, scale: i32, disp: i32, src: i32): void {
  xByte(b, 0xf2);
  emitRex(b, 0, src, idx if idx >= 0 else 0, base, false);
  xByte(b, 0x0f);
  xByte(b, 0x11);
  emitModRmMem(b, src, base, idx, scale, disp);
}

@unsafe
function emitMovssRM(b: Buf, dst: i32, base: i32, idx: i32, scale: i32, disp: i32): void {
  xByte(b, 0xf3);
  emitRex(b, 0, dst, idx if idx >= 0 else 0, base, false);
  xByte(b, 0x0f);
  xByte(b, 0x10);
  emitModRmMem(b, dst, base, idx, scale, disp);
}

@unsafe
function emitMovssMR(b: Buf, base: i32, idx: i32, scale: i32, disp: i32, src: i32): void {
  xByte(b, 0xf3);
  emitRex(b, 0, src, idx if idx >= 0 else 0, base, false);
  xByte(b, 0x0f);
  xByte(b, 0x11);
  emitModRmMem(b, src, base, idx, scale, disp);
}

@unsafe
function emitCvtss2sdRR(b: Buf, dst: i32, src: i32): void {
  xByte(b, 0xf3);
  emitRex(b, 0, dst, 0, src, false);
  xByte(b, 0x0f);
  xByte(b, 0x5a);
  emitModRmReg(b, dst, src);
}

@unsafe
function emitCvtsd2ssRR(b: Buf, dst: i32, src: i32): void {
  xByte(b, 0xf2);
  emitRex(b, 0, dst, 0, src, false);
  xByte(b, 0x0f);
  xByte(b, 0x5a);
  emitModRmReg(b, dst, src);
}

@unsafe
function emitMovupdRM(b: Buf, dst: i32, base: i32, idx: i32, scale: i32, disp: i32): void {
  xByte(b, 0x66);
  emitRex(b, 0, dst, idx if idx >= 0 else 0, base, false);
  xByte(b, 0x0f);
  xByte(b, 0x10);
  emitModRmMem(b, dst, base, idx, scale, disp);
}

@unsafe
function emitMovupdMR(b: Buf, base: i32, idx: i32, scale: i32, disp: i32, src: i32): void {
  xByte(b, 0x66);
  emitRex(b, 0, src, idx if idx >= 0 else 0, base, false);
  xByte(b, 0x0f);
  xByte(b, 0x11);
  emitModRmMem(b, src, base, idx, scale, disp);
}

@unsafe
function emitMovdquRM(b: Buf, dst: i32, base: i32, disp: i32): void {
  xByte(b, 0xf3);
  emitRex(b, 0, dst, 0, base, false);
  xByte(b, 0x0f);
  xByte(b, 0x6f);
  emitModRmMem(b, dst, base, -1, 1, disp);
}

@unsafe
function emitMovdquMR(b: Buf, base: i32, disp: i32, src: i32): void {
  xByte(b, 0xf3);
  emitRex(b, 0, src, 0, base, false);
  xByte(b, 0x0f);
  xByte(b, 0x7f);
  emitModRmMem(b, src, base, -1, 1, disp);
}

@unsafe
function emitSseSdRR(b: Buf, opByte: i32, dst: i32, src: i32): void {
  xByte(b, 0xf2);
  emitRex(b, 0, dst, 0, src, false);
  xByte(b, 0x0f);
  xByte(b, opByte);
  emitModRmReg(b, dst, src);
}

@unsafe
function emitSseSdRM(b: Buf, opByte: i32, dst: i32, base: i32, disp: i32): void {
  xByte(b, 0xf2);
  emitRex(b, 0, dst, 0, base, false);
  xByte(b, 0x0f);
  xByte(b, opByte);
  emitModRmMem(b, dst, base, -1, 1, disp);
}

@unsafe
function emitSsePdRR(b: Buf, opByte: i32, dst: i32, src: i32): void {
  xByte(b, 0x66);
  emitRex(b, 0, dst, 0, src, false);
  xByte(b, 0x0f);
  xByte(b, opByte);
  emitModRmReg(b, dst, src);
}

@unsafe
function emitSsePdRM(b: Buf, opByte: i32, dst: i32, base: i32, disp: i32): void {
  xByte(b, 0x66);
  emitRex(b, 0, dst, 0, base, false);
  xByte(b, 0x0f);
  xByte(b, opByte);
  emitModRmMem(b, dst, base, -1, 1, disp);
}

@unsafe
function emitUnpcklpdRR(b: Buf, dst: i32, src: i32): void {
  xByte(b, 0x66);
  emitRex(b, 0, dst, 0, src, false);
  xByte(b, 0x0f);
  xByte(b, 0x14);
  emitModRmReg(b, dst, src);
}

@unsafe
function emitUnpckhpdRR(b: Buf, dst: i32, src: i32): void {
  xByte(b, 0x66);
  emitRex(b, 0, dst, 0, src, false);
  xByte(b, 0x0f);
  xByte(b, 0x15);
  emitModRmReg(b, dst, src);
}

@unsafe
function emitUcomisdRR(b: Buf, lhs: i32, rhs: i32): void {
  xByte(b, 0x66);
  emitRex(b, 0, lhs, 0, rhs, false);
  xByte(b, 0x0f);
  xByte(b, 0x2e);
  emitModRmReg(b, lhs, rhs);
}

@unsafe
function emitUcomisdRM(b: Buf, lhs: i32, base: i32, disp: i32): void {
  xByte(b, 0x66);
  emitRex(b, 0, lhs, 0, base, false);
  xByte(b, 0x0f);
  xByte(b, 0x2e);
  emitModRmMem(b, lhs, base, -1, 1, disp);
}

@unsafe
function emitMovqXR(b: Buf, xmmDst: i32, gprSrc: i32): void {
  xByte(b, 0x66);
  emitRex(b, 1, xmmDst, 0, gprSrc, false);
  xByte(b, 0x0f);
  xByte(b, 0x6e);
  emitModRmReg(b, xmmDst, gprSrc);
}

@unsafe
function emitMovqXM(b: Buf, xmmDst: i32, base: i32, disp: i32): void {
  xByte(b, 0x66);
  emitRex(b, 1, xmmDst, 0, base, false);
  xByte(b, 0x0f);
  xByte(b, 0x6e);
  emitModRmMem(b, xmmDst, base, -1, 1, disp);
}

@unsafe
function emitMovqRX(b: Buf, gprDst: i32, xmmSrc: i32): void {
  xByte(b, 0x66);
  emitRex(b, 1, xmmSrc, 0, gprDst, false);
  xByte(b, 0x0f);
  xByte(b, 0x7e);
  emitModRmReg(b, xmmSrc, gprDst);
}

@unsafe
function emitMovqMX(b: Buf, base: i32, disp: i32, xmmSrc: i32): void {
  xByte(b, 0x66);
  emitRex(b, 1, xmmSrc, 0, base, false);
  xByte(b, 0x0f);
  xByte(b, 0x7e);
  emitModRmMem(b, xmmSrc, base, -1, 1, disp);
}

@unsafe
function emitCvtsi2sdRR(b: Buf, is64: i32, xmmDst: i32, gprSrc: i32): void {
  xByte(b, 0xf2);
  emitRex(b, is64, xmmDst, 0, gprSrc, false);
  xByte(b, 0x0f);
  xByte(b, 0x2a);
  emitModRmReg(b, xmmDst, gprSrc);
}

@unsafe
function emitCvtsi2sdRM(b: Buf, is64: i32, xmmDst: i32, base: i32, disp: i32): void {
  xByte(b, 0xf2);
  emitRex(b, is64, xmmDst, 0, base, false);
  xByte(b, 0x0f);
  xByte(b, 0x2a);
  emitModRmMem(b, xmmDst, base, -1, 1, disp);
}

@unsafe
function emitCvttsd2siRR(b: Buf, is64: i32, gprDst: i32, xmmSrc: i32): void {
  xByte(b, 0xf2);
  emitRex(b, is64, gprDst, 0, xmmSrc, false);
  xByte(b, 0x0f);
  xByte(b, 0x2c);
  emitModRmReg(b, gprDst, xmmSrc);
}

@unsafe
function emitCvttsd2siRM(b: Buf, is64: i32, gprDst: i32, base: i32, disp: i32): void {
  xByte(b, 0xf2);
  emitRex(b, is64, gprDst, 0, base, false);
  xByte(b, 0x0f);
  xByte(b, 0x2c);
  emitModRmMem(b, gprDst, base, -1, 1, disp);
}

// ---------- FMA3 & AVX2 (VEX) XMM/YMM Encoders ----------

@unsafe
function emitVex3(
  b: Buf,
  map: i32,
  w: i32,
  l: i32,
  pp: i32,
  reg: i32,
  idx: i32,
  rm: i32,
  vvvv: i32
): void {
  xByte(b, 0xc4);
  let rBit: i32 = (~(reg >> 3) & 1) << 7;
  let xBit: i32 = (~(idx >> 3) & 1) << 6;
  let bBit: i32 = (~(rm >> 3) & 1) << 5;
  xByte(b, rBit | xBit | bBit | (map & 31));
  let wBit: i32 = (w & 1) << 7;
  let vBits: i32 = ((~vvvv) & 15) << 3;
  let lBit: i32 = (l & 1) << 2;
  xByte(b, wBit | vBits | lBit | (pp & 3));
}

@unsafe
function emitVmovupdRR(b: Buf, dst: i32, src: i32): void {
  if (dst == src) return;
  emitVex3(b, 1, 0, 1, 1, dst, 0, src, 0);
  xByte(b, 0x10);
  emitModRmReg(b, dst, src);
}

@unsafe
function emitVmovupdRM(b: Buf, dst: i32, base: i32, idx: i32, scale: i32, disp: i32): void {
  emitVex3(b, 1, 0, 1, 1, dst, idx if idx >= 0 else 0, base, 0);
  xByte(b, 0x10);
  emitModRmMem(b, dst, base, idx, scale, disp);
}

@unsafe
function emitVmovupdMR(b: Buf, base: i32, idx: i32, scale: i32, disp: i32, src: i32): void {
  emitVex3(b, 1, 0, 1, 1, src, idx if idx >= 0 else 0, base, 0);
  xByte(b, 0x11);
  emitModRmMem(b, src, base, idx, scale, disp);
}

@unsafe
function emitVexPdRR(b: Buf, l: i32, opByte: i32, dst: i32, src1: i32, src2: i32): void {
  emitVex3(b, 1, 0, l, 1, dst, 0, src2, src1);
  xByte(b, opByte);
  emitModRmReg(b, dst, src2);
}

@unsafe
function emitVexPdRM(b: Buf, l: i32, opByte: i32, dst: i32, src1: i32, base: i32, disp: i32): void {
  emitVex3(b, 1, 0, l, 1, dst, 0, base, src1);
  xByte(b, opByte);
  emitModRmMem(b, dst, base, -1, 1, disp);
}

@unsafe
function emitVbroadcastsdRR(b: Buf, dst: i32, src: i32): void {
  // VEX.256.66.0F38.W0 19 /r
  emitVex3(b, 2, 0, 1, 1, dst, 0, src, 0);
  xByte(b, 0x19);
  emitModRmReg(b, dst, src);
}

@unsafe
function emitVextractf128RR(b: Buf, xmmDst: i32, ymmSrc: i32, imm8: i32): void {
  // VEX.256.66.0F3A.W0 19 /r ib (reg=ymmSrc, rm=xmmDst)
  emitVex3(b, 3, 0, 1, 1, ymmSrc, 0, xmmDst, 0);
  xByte(b, 0x19);
  emitModRmReg(b, ymmSrc, xmmDst);
  xByte(b, imm8 & 255);
}

@unsafe
function emitVfmadd231RR(b: Buf, isVec: i32, dst: i32, src1: i32, src2: i32): void {
  let lBit: i32 = 0x04 if isVec == 2 else 0x00;
  xByte(b, 0xc4);
  xByte(b, ((~(dst >> 3) & 1) << 7) | 0x40 | ((~(src2 >> 3) & 1) << 5) | 0x02);
  xByte(b, 0x80 | (((~src1) & 15) << 3) | lBit | 0x01);
  xByte(b, 0xb8 if isVec != 0 else 0xb9);
  xByte(b, 0xc0 | ((dst & 7) << 3) | (src2 & 7));
}

@unsafe
function emitVfmadd231RM(b: Buf, isVec: i32, dst: i32, src1: i32, base: i32, disp: i32): void {
  let lBit: i32 = 0x04 if isVec == 2 else 0x00;
  xByte(b, 0xc4);
  xByte(b, ((~(dst >> 3) & 1) << 7) | 0x40 | ((~(base >> 3) & 1) << 5) | 0x02);
  xByte(b, 0x80 | (((~src1) & 15) << 3) | lBit | 0x01);
  xByte(b, 0xb8 if isVec != 0 else 0xb9);
  emitModRmMem(b, dst, base, -1, 1, disp);
}

// ---------- Value Location & Type Helpers ----------

@unsafe
function is64BitType(ty: i32): bool {
  return ty == TY_I64 || ty == TY_U64 || ty == TY_USIZE || ty == TY_F64 || isPtrType(ty);
}

@unsafe
function isFloatScalarType(ty: i32): bool {
  return ty == TY_F64 || ty == TY_F32;
}

@unsafe
function isConstI64Val(f: SsaFunc, v: i32): bool {
  if (v < 0 || v >= f.valCount) return false;
  if ((f.valFlagsPtr[v] & VF_CONST) == 0) return false;
  let ty: i32 = f.valTypePtr[v];
  return ty != TY_F64 && ty != TY_F32;
}

@unsafe
function spillOff(ctx: EmitCtx, slot: i32): i32 {
  return -(ctx.spillBaseOff + (slot + 1) * 8);
}

// Unified location id:
//   0..15     -> GPR
//   16..31    -> XMM (16 + xmm)
//   32 + slot -> spill slot
//   -1        -> unassigned/dead
//   -2        -> rematerializable OP_CONST_I64 (LOC_REMAT_ENC)
@unsafe
function valLoc(ctx: EmitCtx, v: i32): i32 {
  if (v < 0 || v >= ctx.f.valCount) return -1;
  let loc: i32 = ctx.ra.valLocPtr[v];
  if (loc == LOC_REMAT) return LOC_REMAT_ENC;
  if (loc >= 0) {
    if (ctx.ra.valIsXmmPtr[v] != 0) return LOC_XMM_BASE + (loc & 15);
    return loc & 15;
  }
  let slot: i32 = -(loc + 1);
  if (slot >= 0 && slot < ctx.ra.spillSlotCount) {
    return LOC_SPILL_BASE + slot;
  }
  return -1;
}

@unsafe
function isGprLoc(loc: i32): bool { return loc >= 0 && loc < 16; }

@unsafe
function isXmmLoc(loc: i32): bool { return loc >= LOC_XMM_BASE && loc < LOC_SPILL_BASE; }

@unsafe
function isSpillLoc(loc: i32): bool { return loc >= LOC_SPILL_BASE; }

@unsafe
function isRematLoc(loc: i32): bool { return loc == LOC_REMAT_ENC; }

@unsafe
function rematImm(ctx: EmitCtx, v: i32): i64 {
  if (v >= 0 && v < ctx.f.valCount) {
    if ((ctx.f.valFlagsPtr[v] & VF_CONST) != 0) {
      return ctx.f.valConstPtr[v];
    }
    let defId: i32 = ctx.f.valDefInstPtr[v];
    if (defId >= 0 && defId < ctx.f.instCount) {
      return (ssaInstPtr(ctx.f, defId) as SsaInst).imm64;
    }
  }
  return 0i64;
}

@unsafe
function isVec4Val(ctx: EmitCtx, v: i32): bool {
  return v >= 0 && v < ctx.f.valCount && (ctx.f.valFlagsPtr[v] & VF_VEC4) != 0;
}

@unsafe
function vecKind(ctx: EmitCtx, v: i32): i32 {
  if (v < 0 || v >= ctx.f.valCount) return 0;
  if ((ctx.f.valFlagsPtr[v] & (VF_VEC4 | VF_VEC8)) != 0) return 2;
  if (ctx.ra.valIsVecPtr[v] != 0) return 1;
  return 0;
}

@unsafe
function locSpillOff(ctx: EmitCtx, loc: i32): i32 {
  return spillOff(ctx, loc - LOC_SPILL_BASE);
}

@unsafe
function locSpillOffVec(ctx: EmitCtx, loc: i32, isVec: i32): i32 {
  let slot: i32 = loc - LOC_SPILL_BASE;
  if (isVec == 2) return spillOff(ctx, slot + 3);
  return spillOff(ctx, slot);
}

// Move 64-bit, 128-bit, or 256-bit value between any two unified locations.
// Note: when moving spill->spill, uses XMM15 so R11/XMM14 cycle-breakers stay intact!
@unsafe
function emitLocMove(ctx: EmitCtx, dstLoc: i32, srcLoc: i32, isVec: i32): void {
  if (dstLoc < 0 || srcLoc < 0 || dstLoc == srcLoc) return;
  let b: Buf = ctx.b;

  if (isVec == 2) {
    if (isXmmLoc(dstLoc) && isXmmLoc(srcLoc)) {
      emitVmovupdRR(b, dstLoc - LOC_XMM_BASE, srcLoc - LOC_XMM_BASE);
      return;
    }
    if (isXmmLoc(dstLoc) && isSpillLoc(srcLoc)) {
      emitVmovupdRM(b, dstLoc - LOC_XMM_BASE, GPR_RBP, -1, 1, locSpillOffVec(ctx, srcLoc, 2));
      return;
    }
    if (isSpillLoc(dstLoc) && isXmmLoc(srcLoc)) {
      emitVmovupdMR(b, GPR_RBP, -1, 1, locSpillOffVec(ctx, dstLoc, 2), srcLoc - LOC_XMM_BASE);
      return;
    }
    if (isSpillLoc(dstLoc) && isSpillLoc(srcLoc)) {
      emitVmovupdRM(b, XMM15, GPR_RBP, -1, 1, locSpillOffVec(ctx, srcLoc, 2));
      emitVmovupdMR(b, GPR_RBP, -1, 1, locSpillOffVec(ctx, dstLoc, 2), XMM15);
      return;
    }
  }

  if (isVec != 0) {
    if (isXmmLoc(dstLoc) && isXmmLoc(srcLoc)) {
      emitMovapdRR(b, dstLoc - LOC_XMM_BASE, srcLoc - LOC_XMM_BASE);
      return;
    }
    if (isXmmLoc(dstLoc) && isSpillLoc(srcLoc)) {
      emitMovupdRM(b, dstLoc - LOC_XMM_BASE, GPR_RBP, -1, 1, locSpillOff(ctx, srcLoc));
      return;
    }
    if (isSpillLoc(dstLoc) && isXmmLoc(srcLoc)) {
      emitMovupdMR(b, GPR_RBP, -1, 1, locSpillOff(ctx, dstLoc), srcLoc - LOC_XMM_BASE);
      return;
    }
    if (isSpillLoc(dstLoc) && isSpillLoc(srcLoc)) {
      emitMovupdRM(b, XMM15, GPR_RBP, -1, 1, locSpillOff(ctx, srcLoc));
      emitMovupdMR(b, GPR_RBP, -1, 1, locSpillOff(ctx, dstLoc), XMM15);
      return;
    }
  }

  if (isGprLoc(dstLoc) && isGprLoc(srcLoc)) {
    emitMovRR(b, dstLoc, srcLoc);
  } else if (isGprLoc(dstLoc) && isSpillLoc(srcLoc)) {
    emitMovRM(b, dstLoc, GPR_RBP, -1, 1, locSpillOff(ctx, srcLoc));
  } else if (isSpillLoc(dstLoc) && isGprLoc(srcLoc)) {
    emitMovMR(b, GPR_RBP, -1, 1, locSpillOff(ctx, dstLoc), srcLoc);
  } else if (isXmmLoc(dstLoc) && isXmmLoc(srcLoc)) {
    emitMovsdRR(b, dstLoc - LOC_XMM_BASE, srcLoc - LOC_XMM_BASE);
  } else if (isXmmLoc(dstLoc) && isSpillLoc(srcLoc)) {
    emitMovsdRM(b, dstLoc - LOC_XMM_BASE, GPR_RBP, -1, 1, locSpillOff(ctx, srcLoc));
  } else if (isSpillLoc(dstLoc) && isXmmLoc(srcLoc)) {
    emitMovsdMR(b, GPR_RBP, -1, 1, locSpillOff(ctx, dstLoc), srcLoc - LOC_XMM_BASE);
  } else if (isXmmLoc(dstLoc) && isGprLoc(srcLoc)) {
    emitMovqXR(b, dstLoc - LOC_XMM_BASE, srcLoc);
  } else if (isGprLoc(dstLoc) && isXmmLoc(srcLoc)) {
    emitMovqRX(b, dstLoc, srcLoc - LOC_XMM_BASE);
  } else if (isSpillLoc(dstLoc) && isSpillLoc(srcLoc)) {
    emitMovsdRM(b, XMM15, GPR_RBP, -1, 1, locSpillOff(ctx, srcLoc));
    emitMovsdMR(b, GPR_RBP, -1, 1, locSpillOff(ctx, dstLoc), XMM15);
  }
}

@unsafe
function moveValToLoc(ctx: EmitCtx, dstLoc: i32, srcVal: i32, srcLoc: i32, isVec: i32): void {
  if (dstLoc < 0) return;
  if (isRematLoc(srcLoc)) {
    emitConstI64Inst(ctx, dstLoc, rematImm(ctx, srcVal));
    return;
  }
  emitLocMove(ctx, dstLoc, srcLoc, isVec);
}

@unsafe
function loadValToGpr(ctx: EmitCtx, v: i32, dstGpr: i32): void {
  let loc: i32 = valLoc(ctx, v);
  if (isRematLoc(loc)) {
    emitConstI64Inst(ctx, dstGpr, rematImm(ctx, v));
    return;
  }
  if (loc < 0) return;
  emitLocMove(ctx, dstGpr, loc, 0);
}

@unsafe
function storeGprToVal(ctx: EmitCtx, v: i32, srcGpr: i32): void {
  let loc: i32 = valLoc(ctx, v);
  if (loc < 0) return;
  emitLocMove(ctx, loc, srcGpr, 0);
}

@unsafe
function loadValToXmm(ctx: EmitCtx, v: i32, dstXmm: i32, isVec: i32): void {
  let loc: i32 = valLoc(ctx, v);
  if (isRematLoc(loc)) {
    emitConstI64Inst(ctx, LOC_XMM_BASE + dstXmm, rematImm(ctx, v));
    return;
  }
  if (loc < 0) return;
  emitLocMove(ctx, LOC_XMM_BASE + dstXmm, loc, isVec);
}

@unsafe
function storeXmmToVal(ctx: EmitCtx, v: i32, srcXmm: i32, isVec: i32): void {
  let loc: i32 = valLoc(ctx, v);
  if (loc < 0) return;
  emitLocMove(ctx, loc, LOC_XMM_BASE + srcXmm, isVec);
}

// ---------- Parallel Copy Resolver (handles permutations & cycles) ----------

@unsafe
function ensurePcCap(ctx: EmitCtx, need: i32): void {
  if (need <= ctx.pcCap) return;
  let nc: i32 = ctx.pcCap * 2;
  while (nc < need) nc *= 2;
  ctx.pcDst = alloc(nc * 4) as ptr<i32>;
  ctx.pcSrc = alloc(nc * 4) as ptr<i32>;
  ctx.pcIsVec = alloc(nc * 4) as ptr<i32>;
  ctx.pcCap = nc;
}

@unsafe
function emitParallelCopies(ctx: EmitCtx, count: i32): void {
  let rem: i32 = 0;
  for (let i: i32 = 0; i < count; i++) {
    let d: i32 = ctx.pcDst[i];
    let s: i32 = ctx.pcSrc[i];
    if (d >= 0 && s >= 0 && d != s) {
      ctx.pcDst[rem] = d;
      ctx.pcSrc[rem] = s;
      ctx.pcIsVec[rem] = ctx.pcIsVec[i];
      rem += 1;
    }
  }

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
        break;
      }
    }

    if (readyIdx >= 0) {
      emitLocMove(ctx, ctx.pcDst[readyIdx], ctx.pcSrc[readyIdx], ctx.pcIsVec[readyIdx]);
      rem -= 1;
      if (readyIdx < rem) {
        ctx.pcDst[readyIdx] = ctx.pcDst[rem];
        ctx.pcSrc[readyIdx] = ctx.pcSrc[rem];
        ctx.pcIsVec[readyIdx] = ctx.pcIsVec[rem];
      }
    } else {
      // Break a cycle using R11 (GPR/scalar) or XMM14 (XMM/vec), leaving XMM15 free for spill->spill
      let origSrc: i32 = ctx.pcSrc[0];
      let vecFlag: i32 = ctx.pcIsVec[0];
      let scratchLoc: i32 = (LOC_XMM_BASE + XMM14) if (vecFlag != 0 || isXmmLoc(origSrc)) else GPR_R11;
      emitLocMove(ctx, scratchLoc, origSrc, vecFlag);
      for (let j: i32 = 0; j < rem; j++) {
        if (ctx.pcSrc[j] == origSrc) {
          ctx.pcSrc[j] = scratchLoc;
        }
      }
    }
  }
}

@unsafe
function edgeHasNonTrivialCopy(ctx: EmitCtx, targetBlkId: i32, argStart: i32, argCount: i32): bool {
  if (argCount <= 0 || targetBlkId < 0) return false;
  let f: SsaFunc = ctx.f;
  let tblk: SsaBlock = ssaBlockPtr(f, targetBlkId) as SsaBlock;
  let n: i32 = argCount if argCount < tblk.paramCount else tblk.paramCount;
  for (let i: i32 = 0; i < n; i++) {
    let dstVal: i32 = f.blockParamsPtr[tblk.paramStart + i];
    let srcVal: i32 = f.jmpArgsPtr[argStart + i];
    let dLoc: i32 = valLoc(ctx, dstVal);
    let sLoc: i32 = valLoc(ctx, srcVal);
    if (dLoc >= 0 && (sLoc >= 0 || isRematLoc(sLoc)) && dLoc != sLoc) return true;
  }
  return false;
}

@unsafe
function emitEdgeCopies(ctx: EmitCtx, targetBlkId: i32, argStart: i32, argCount: i32): void {
  if (argCount <= 0 || targetBlkId < 0) return;
  let f: SsaFunc = ctx.f;
  let tblk: SsaBlock = ssaBlockPtr(f, targetBlkId) as SsaBlock;
  let n: i32 = argCount if argCount < tblk.paramCount else tblk.paramCount;
  if (n <= 0) return;
  ensurePcCap(ctx, n);
  let pcN: i32 = 0;
  for (let i: i32 = 0; i < n; i++) {
    let dstVal: i32 = f.blockParamsPtr[tblk.paramStart + i];
    let srcVal: i32 = f.jmpArgsPtr[argStart + i];
    let dLoc: i32 = valLoc(ctx, dstVal);
    let sLoc: i32 = valLoc(ctx, srcVal);
    if (dLoc >= 0 && sLoc >= 0) {
      let vk0: i32 = vecKind(ctx, dstVal);
      let vk1: i32 = vecKind(ctx, srcVal);
      ctx.pcDst[pcN] = dLoc;
      ctx.pcSrc[pcN] = sLoc;
      ctx.pcIsVec[pcN] = vk0 if vk0 > vk1 else vk1;
      pcN += 1;
    }
  }
  if (pcN > 0) emitParallelCopies(ctx, pcN);
  // Materialize rematerializable constants AFTER parallel copies so no non-remat source is clobbered
  for (let i: i32 = 0; i < n; i++) {
    let dstVal: i32 = f.blockParamsPtr[tblk.paramStart + i];
    let srcVal: i32 = f.jmpArgsPtr[argStart + i];
    let dLoc: i32 = valLoc(ctx, dstVal);
    let sLoc: i32 = valLoc(ctx, srcVal);
    if (dLoc >= 0 && isRematLoc(sLoc)) {
      emitConstI64Inst(ctx, dLoc, rematImm(ctx, srcVal));
    }
  }
}

// ---------- ABI Helpers ----------

@unsafe
function abiParamGpr(abi: i32, idx: i32): i32 {
  if (abi == ABI_WIN64) {
    if (idx == 0) return GPR_RCX;
    if (idx == 1) return GPR_RDX;
    if (idx == 2) return GPR_R8;
    return GPR_R9;
  }
  if (idx == 0) return GPR_RDI;
  if (idx == 1) return GPR_RSI;
  if (idx == 2) return GPR_RDX;
  if (idx == 3) return GPR_RCX;
  if (idx == 4) return GPR_R8;
  return GPR_R9;
}

@unsafe
function abiMaxRegArgs(abi: i32): i32 {
  return 4 if abi == ABI_WIN64 else 6;
}

// ---------- Jump Patching ----------

@unsafe
function addBlkJmpPatch(ctx: EmitCtx, patchOff: i32, targetBlk: i32): void {
  if (ctx.jmpPatchCount >= ctx.jmpPatchCap) {
    let nc: i32 = ctx.jmpPatchCap * 2;
    let np: ptr<i32> = alloc(nc * 4) as ptr<i32>;
    let nt: ptr<i32> = alloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < ctx.jmpPatchCount; i++) {
      np[i] = ctx.jmpPatches[i];
      nt[i] = ctx.jmpTargets[i];
    }
    ctx.jmpPatches = np;
    ctx.jmpTargets = nt;
    ctx.jmpPatchCap = nc;
  }
  let idx: i32 = ctx.jmpPatchCount;
  ctx.jmpPatches[idx] = patchOff;
  ctx.jmpTargets[idx] = targetBlk;
  ctx.jmpPatchCount = idx + 1;
}

@unsafe
function emitJmpBlk(ctx: EmitCtx, targetBlk: i32): void {
  xByte(ctx.b, 0xe9);
  let pOff: i32 = xLen(ctx.b);
  xU32(ctx.b, 0);
  addBlkJmpPatch(ctx, pOff, targetBlk);
}

@unsafe
function emitJccBlk(ctx: EmitCtx, jccOp2: i32, targetBlk: i32): void {
  xByte(ctx.b, 0x0f);
  xByte(ctx.b, jccOp2);
  let pOff: i32 = xLen(ctx.b);
  xU32(ctx.b, 0);
  addBlkJmpPatch(ctx, pOff, targetBlk);
}

// ---------- Prologue & Epilogue ----------

@unsafe
function emitPrologue(ctx: EmitCtx): void {
  let b: Buf = ctx.b;
  if (ctx.hasFrame != 0) {
    xByte(b, 0x55); // push rbp
    xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xe5); // mov rbp, rsp
  }
  for (let i: i32 = 0; i < ctx.pushedGprCount; i++) {
    emitPushGpr(b, ctx.pushedGprs[i]);
  }
  if (ctx.subBytes > 0) {
    if (ctx.subBytes <= 127) {
      xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xec); xByte(b, ctx.subBytes);
    } else {
      xByte(b, 0x48); xByte(b, 0x81); xByte(b, 0xec); xU32(b, ctx.subBytes);
    }
  }
  if (ctx.hasFrame != 0 && ctx.st.abi == ABI_WIN64 && ctx.savedXmmCount > 0) {
    for (let i: i32 = 0; i < ctx.savedXmmCount; i++) {
      let off: i32 = -(ctx.xmmSaveBaseOff + (i + 1) * 16);
      emitMovdquMR(b, GPR_RBP, off, ctx.savedXmms[i]);
    }
  }
}

@unsafe
function emitEpilogueRestore(ctx: EmitCtx): void {
  let b: Buf = ctx.b;
  if (ctx.hasFrame == 0) {
    if (ctx.subBytes > 0) {
      if (ctx.subBytes <= 127) {
        xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xc4); xByte(b, ctx.subBytes);
      } else {
        xByte(b, 0x48); xByte(b, 0x81); xByte(b, 0xc4); xU32(b, ctx.subBytes);
      }
    }
    let i: i32 = ctx.pushedGprCount - 1;
    while (i >= 0) {
      emitPopGpr(b, ctx.pushedGprs[i]);
      i -= 1;
    }
    return;
  }
  if (ctx.st.abi == ABI_WIN64 && ctx.savedXmmCount > 0) {
    for (let i: i32 = 0; i < ctx.savedXmmCount; i++) {
      let off: i32 = -(ctx.xmmSaveBaseOff + (i + 1) * 16);
      emitMovdquRM(b, ctx.savedXmms[i], GPR_RBP, off);
    }
  }
  if (ctx.pushedGprCount == 0) {
    if (ctx.subBytes > 0) {
      xByte(b, 0xc9); // leave (mov rsp, rbp; pop rbp)
    } else {
      xByte(b, 0x5d); // pop rbp
    }
    return;
  }
  if (ctx.subBytes > 0) {
    let leaOff: i32 = -(ctx.pushedGprCount * 8);
    xByte(b, 0x48); xByte(b, 0x8d); xByte(b, 0x65); xByte(b, leaOff & 255); // lea rsp, [rbp - pushed*8]
  }
  let i: i32 = ctx.pushedGprCount - 1;
  while (i >= 0) {
    emitPopGpr(b, ctx.pushedGprs[i]);
    i -= 1;
  }
  xByte(b, 0x5d); // pop rbp
}

@unsafe
function emitEpilogue(ctx: EmitCtx): void {
  emitEpilogueRestore(ctx);
  xByte(ctx.b, 0xc3); // ret
}

// ---------- Memory Address Resolution for OP_LOAD / OP_STORE / OP_VEC_LOAD / OP_VEC_STORE ----------

struct MemAddr {
  base: i32;
  idx: i32;
  scale: i32;
  disp: i32;
}

// Resolves [baseVal + idxVal * scale + disp] using at most R11 as scratch.
// If R11 is returned as base or idx, R11 holds the computed register value/address.
@unsafe
function resolveMemAddr(ctx: EmitCtx, baseVal: i32, idxVal: i32, scale: i32, disp64: i64, out: MemAddr): void {
  let b: Buf = ctx.b;
  let disp: i32 = disp64 as i32;
  let effScale: i32 = scale if scale > 0 else 1;
  let baseLoc: i32 = valLoc(ctx, baseVal);
  let idxLoc: i32 = valLoc(ctx, idxVal) if idxVal >= 0 else -1;
  let sibScale: bool = effScale == 1 || effScale == 2 || effScale == 4 || effScale == 8;

  if (idxVal >= 0 && isRematLoc(idxLoc)) {
    let foldedDisp: i64 = disp64 + rematImm(ctx, idxVal) * (effScale as i64);
    if (fitsImm32(foldedDisp)) {
      disp = foldedDisp as i32;
      idxLoc = -1;
    }
  }

  if (idxVal < 0 || idxLoc == -1) {
    if (isGprLoc(baseLoc)) {
      out.base = baseLoc;
    } else {
      moveValToLoc(ctx, GPR_R11, baseVal, baseLoc, 0);
      out.base = GPR_R11;
    }
    out.idx = -1;
    out.scale = 1;
    out.disp = disp;
    return;
  }

  if (isGprLoc(baseLoc) && isGprLoc(idxLoc)) {
    if (sibScale && idxLoc != GPR_RSP) {
      out.base = baseLoc;
      out.idx = idxLoc;
      out.scale = effScale;
      out.disp = disp;
    } else {
      if (effScale == 1) emitMovRR(b, GPR_R11, idxLoc);
      else emitImulRRI(b, 1, GPR_R11, idxLoc, effScale as i64);
      out.base = baseLoc;
      out.idx = GPR_R11;
      out.scale = 1;
      out.disp = disp;
    }
    return;
  }

  if (!isGprLoc(baseLoc) && isGprLoc(idxLoc) && sibScale && idxLoc != GPR_RSP) {
    moveValToLoc(ctx, GPR_R11, baseVal, baseLoc, 0);
    out.base = GPR_R11;
    out.idx = idxLoc;
    out.scale = effScale;
    out.disp = disp;
    return;
  }

  if (isGprLoc(baseLoc) && !isGprLoc(idxLoc) && sibScale) {
    moveValToLoc(ctx, GPR_R11, idxVal, idxLoc, 0);
    out.base = baseLoc;
    out.idx = GPR_R11;
    out.scale = effScale;
    out.disp = disp;
    return;
  }

  // Fallback: compute base + idx * effScale into R11 using only R11
  if (isGprLoc(idxLoc)) {
    if (effScale == 1) emitMovRR(b, GPR_R11, idxLoc);
    else emitImulRRI(b, 1, GPR_R11, idxLoc, effScale as i64);
  } else {
    moveValToLoc(ctx, GPR_R11, idxVal, idxLoc, 0);
    if (effScale != 1) emitImulRRI(b, 1, GPR_R11, GPR_R11, effScale as i64);
  }
  if (isGprLoc(baseLoc)) {
    emitAluRR(b, OP_ADD, GPR_R11, baseLoc);
  } else if (isSpillLoc(baseLoc)) {
    emitAluRM(b, OP_ADD, GPR_R11, GPR_RBP, locSpillOff(ctx, baseLoc));
  } else if (isRematLoc(baseLoc)) {
    let baseImm: i64 = rematImm(ctx, baseVal);
    if (fitsImm32(baseImm)) {
      emitAluRImm(b, OP_ADD, GPR_R11, baseImm);
    } else {
      emitPushGpr(b, GPR_R10);
      emitConstI64Inst(ctx, GPR_R10, baseImm);
      emitAluRR(b, OP_ADD, GPR_R11, GPR_R10);
      emitPopGpr(b, GPR_R10);
    }
  } else {
    // base in XMM (edge case): add via R10 preserve
    emitPushGpr(b, GPR_R10);
    emitLocMove(ctx, GPR_R10, baseLoc, 0);
    emitAluRR(b, OP_ADD, GPR_R11, GPR_R10);
    emitPopGpr(b, GPR_R10);
  }
  out.base = GPR_R11;
  out.idx = -1;
  out.scale = 1;
  out.disp = disp;
}

// ---------- Condition Code Tables ----------

@unsafe
function mapIntSetCc(cc: i32): i32 {
  if (cc == CC_EQ) return 0x94;
  if (cc == CC_NE) return 0x95;
  if (cc == CC_LT) return 0x9c;
  if (cc == CC_LE) return 0x9e;
  if (cc == CC_GT) return 0x9f;
  return 0x9d; // CC_GE
}

@unsafe
function flipCmpCc(cc: i32): i32 {
  if (cc == CC_LT) return CC_GT;
  if (cc == CC_LE) return CC_GE;
  if (cc == CC_GT) return CC_LT;
  if (cc == CC_GE) return CC_LE;
  return cc;
}

@unsafe
function mapFloatSetCc(cc: i32): i32 {
  if (cc == CC_EQ) return 0x94;
  if (cc == CC_NE) return 0x95;
  if (cc == CC_LT) return 0x92; // setb
  if (cc == CC_LE) return 0x96; // setbe
  if (cc == CC_GT) return 0x97; // seta
  return 0x93; // CC_GE -> setae
}

// ---------- Instruction Emitters ----------

@unsafe
function emitConstI64Inst(ctx: EmitCtx, dstLoc: i32, imm: i64): void {
  let b: Buf = ctx.b;
  if (isGprLoc(dstLoc)) {
    emitMovImm64(b, dstLoc, imm);
  } else if (isXmmLoc(dstLoc)) {
    if (imm == (0i64)) {
      emitXorpdRR(b, dstLoc - LOC_XMM_BASE, dstLoc - LOC_XMM_BASE);
    } else {
      emitMovImm64(b, GPR_R11, imm);
      emitMovqXR(b, dstLoc - LOC_XMM_BASE, GPR_R11);
    }
  } else if (isSpillLoc(dstLoc)) {
    let off: i32 = locSpillOff(ctx, dstLoc);
    if (fitsImm32(imm)) {
      emitRex(b, 1, 0, 0, GPR_RBP, false);
      xByte(b, 0xc7);
      emitModRmMem(b, 0, GPR_RBP, -1, 1, off);
      xU32(b, imm as i32);
    } else {
      emitMovImm64(b, GPR_R11, imm);
      emitMovMR(b, GPR_RBP, -1, 1, off, GPR_R11);
    }
  }
}

@unsafe
function emitConstF64Inst(ctx: EmitCtx, dstLoc: i32, bits: i64): void {
  let b: Buf = ctx.b;
  if (isXmmLoc(dstLoc)) {
    let x: i32 = dstLoc - LOC_XMM_BASE;
    if (bits == (0i64)) {
      emitXorpdRR(b, x, x);
    } else {
      emitMovImm64(b, GPR_R11, bits);
      emitMovqXR(b, x, GPR_R11);
    }
  } else {
    emitConstI64Inst(ctx, dstLoc, bits);
  }
}

@unsafe
function emitBinaryAluImm(ctx: EmitCtx, op: i32, dstLoc: i32, srcVal: i32, imm: i64): void {
  let b: Buf = ctx.b;
  let srcLoc: i32 = valLoc(ctx, srcVal);
  if (isGprLoc(dstLoc)) {
    if (op == OP_ADD && isGprLoc(srcLoc) && dstLoc != srcLoc && imm != (0i64)) {
      emitLea(b, dstLoc, srcLoc, -1, 1, imm as i32);
      return;
    }
    if (dstLoc != srcLoc) moveValToLoc(ctx, dstLoc, srcVal, srcLoc, 0);
    if (imm != (0i64) || op == OP_AND) {
      emitAluRImm(b, op, dstLoc, imm);
    }
  } else if (isSpillLoc(dstLoc)) {
    moveValToLoc(ctx, GPR_R11, srcVal, srcLoc, 0);
    if (imm != (0i64) || op == OP_AND) {
      emitAluRImm(b, op, GPR_R11, imm);
    }
    emitMovMR(b, GPR_RBP, -1, 1, locSpillOff(ctx, dstLoc), GPR_R11);
  }
}

@unsafe
function emitBinaryAlu(ctx: EmitCtx, inst: SsaInst): void {
  let f: SsaFunc = ctx.f;
  let op: i32 = inst.op;
  let dstLoc: i32 = valLoc(ctx, inst.dstVal);
  if (dstLoc < 0) return;

  let isComm: bool = op == OP_ADD || op == OP_AND || op == OP_OR || op == OP_XOR;
  if (isConstI64Val(f, inst.arg1)) {
    let c1: i64 = f.valConstPtr[inst.arg1];
    if (fitsImm32(c1)) {
      emitBinaryAluImm(ctx, op, dstLoc, inst.arg0, c1);
      return;
    }
  }
  if (isComm && isConstI64Val(f, inst.arg0)) {
    let c0: i64 = f.valConstPtr[inst.arg0];
    if (fitsImm32(c0)) {
      emitBinaryAluImm(ctx, op, dstLoc, inst.arg1, c0);
      return;
    }
  }

  let b: Buf = ctx.b;
  let loc0: i32 = valLoc(ctx, inst.arg0);
  let loc1: i32 = valLoc(ctx, inst.arg1);

  if (isGprLoc(dstLoc)) {
    if (op == OP_ADD && isGprLoc(loc0) && isGprLoc(loc1) && dstLoc != loc0 && dstLoc != loc1) {
      if (loc1 != GPR_RSP) {
        emitLea(b, dstLoc, loc0, loc1, 1, 0);
        return;
      } else if (loc0 != GPR_RSP) {
        emitLea(b, dstLoc, loc1, loc0, 1, 0);
        return;
      }
    }
    if (dstLoc == loc1 && dstLoc != loc0) {
      if (isComm) {
        if (isGprLoc(loc0)) emitAluRR(b, op, dstLoc, loc0);
        else if (isSpillLoc(loc0)) emitAluRM(b, op, dstLoc, GPR_RBP, locSpillOff(ctx, loc0));
        else if (isRematLoc(loc0) && fitsImm32(rematImm(ctx, inst.arg0))) {
          emitAluRImm(b, op, dstLoc, rematImm(ctx, inst.arg0));
        } else {
          moveValToLoc(ctx, GPR_R11, inst.arg0, loc0, 0);
          emitAluRR(b, op, dstLoc, GPR_R11);
        }
      } else {
        // Non-commutative OP_SUB where dst == arg1 != arg0
        moveValToLoc(ctx, GPR_R11, inst.arg0, loc0, 0);
        emitAluRR(b, op, GPR_R11, dstLoc);
        emitMovRR(b, dstLoc, GPR_R11);
      }
      return;
    }

    if (dstLoc != loc0) moveValToLoc(ctx, dstLoc, inst.arg0, loc0, 0);
    if (isGprLoc(loc1)) {
      emitAluRR(b, op, dstLoc, loc1);
    } else if (isSpillLoc(loc1)) {
      emitAluRM(b, op, dstLoc, GPR_RBP, locSpillOff(ctx, loc1));
    } else if (isRematLoc(loc1) && fitsImm32(rematImm(ctx, inst.arg1))) {
      emitAluRImm(b, op, dstLoc, rematImm(ctx, inst.arg1));
    } else {
      moveValToLoc(ctx, GPR_R11, inst.arg1, loc1, 0);
      emitAluRR(b, op, dstLoc, GPR_R11);
    }
  } else if (isSpillLoc(dstLoc)) {
    moveValToLoc(ctx, GPR_R11, inst.arg0, loc0, 0);
    if (isGprLoc(loc1)) {
      emitAluRR(b, op, GPR_R11, loc1);
    } else if (isSpillLoc(loc1)) {
      emitAluRM(b, op, GPR_R11, GPR_RBP, locSpillOff(ctx, loc1));
    } else if (isRematLoc(loc1)) {
      let imm1: i64 = rematImm(ctx, inst.arg1);
      if (fitsImm32(imm1)) {
        emitAluRImm(b, op, GPR_R11, imm1);
      } else {
        emitPushGpr(b, GPR_R10);
        emitConstI64Inst(ctx, GPR_R10, imm1);
        emitAluRR(b, op, GPR_R11, GPR_R10);
        emitPopGpr(b, GPR_R10);
      }
    } else if (loc1 >= 0) {
      emitPushGpr(b, GPR_R10);
      emitLocMove(ctx, GPR_R10, loc1, 0);
      emitAluRR(b, op, GPR_R11, GPR_R10);
      emitPopGpr(b, GPR_R10);
    }
    emitMovMR(b, GPR_RBP, -1, 1, locSpillOff(ctx, dstLoc), GPR_R11);
  }
}

@unsafe
function emitMulImm(ctx: EmitCtx, dstLoc: i32, srcVal: i32, srcLoc: i32, imm: i64, is64: i32): void {
  let b: Buf = ctx.b;
  let leaScale: i32 = 0;
  if (imm == (3i64)) leaScale = 2;
  else if (imm == (5i64)) leaScale = 4;
  else if (imm == (9i64)) leaScale = 8;

  if (leaScale != 0) {
    if (isGprLoc(dstLoc)) {
      if (isGprLoc(srcLoc) && srcLoc != GPR_RSP) {
        emitLea(b, dstLoc, srcLoc, srcLoc, leaScale, 0);
        return;
      }
      if (!isGprLoc(srcLoc)) {
        moveValToLoc(ctx, GPR_R11, srcVal, srcLoc, 0);
        emitLea(b, dstLoc, GPR_R11, GPR_R11, leaScale, 0);
        return;
      }
    } else if (isSpillLoc(dstLoc)) {
      if (isGprLoc(srcLoc) && srcLoc != GPR_RSP) {
        emitLea(b, GPR_R11, srcLoc, srcLoc, leaScale, 0);
      } else {
        moveValToLoc(ctx, GPR_R11, srcVal, srcLoc, 0);
        emitLea(b, GPR_R11, GPR_R11, GPR_R11, leaScale, 0);
      }
      emitMovMR(b, GPR_RBP, -1, 1, locSpillOff(ctx, dstLoc), GPR_R11);
      return;
    }
  }

  if (isGprLoc(dstLoc)) {
    if (isGprLoc(srcLoc)) emitImulRRI(b, is64, dstLoc, srcLoc, imm);
    else if (isSpillLoc(srcLoc)) emitImulRMI(b, is64, dstLoc, GPR_RBP, locSpillOff(ctx, srcLoc), imm);
    else {
      moveValToLoc(ctx, dstLoc, srcVal, srcLoc, 0);
      emitImulRRI(b, is64, dstLoc, dstLoc, imm);
    }
  } else if (isSpillLoc(dstLoc)) {
    if (isGprLoc(srcLoc)) emitImulRRI(b, is64, GPR_R11, srcLoc, imm);
    else if (isSpillLoc(srcLoc)) emitImulRMI(b, is64, GPR_R11, GPR_RBP, locSpillOff(ctx, srcLoc), imm);
    else {
      moveValToLoc(ctx, GPR_R11, srcVal, srcLoc, 0);
      emitImulRRI(b, is64, GPR_R11, GPR_R11, imm);
    }
    emitMovMR(b, GPR_RBP, -1, 1, locSpillOff(ctx, dstLoc), GPR_R11);
  }
}

@unsafe
function emitMulInst(ctx: EmitCtx, inst: SsaInst): void {
  let f: SsaFunc = ctx.f;
  let b: Buf = ctx.b;
  let dstLoc: i32 = valLoc(ctx, inst.dstVal);
  if (dstLoc < 0) return;
  let is64: i32 = 1 if is64BitType(inst.ty) else 0;

  // Immediate strength-reduction (lea *3/*5/*9) and 3-operand imul
  if (isConstI64Val(f, inst.arg1) && fitsImm32(f.valConstPtr[inst.arg1])) {
    emitMulImm(ctx, dstLoc, inst.arg0, valLoc(ctx, inst.arg0), f.valConstPtr[inst.arg1], is64);
    return;
  }
  if (isConstI64Val(f, inst.arg0) && fitsImm32(f.valConstPtr[inst.arg0])) {
    emitMulImm(ctx, dstLoc, inst.arg1, valLoc(ctx, inst.arg1), f.valConstPtr[inst.arg0], is64);
    return;
  }

  let loc0: i32 = valLoc(ctx, inst.arg0);
  let loc1: i32 = valLoc(ctx, inst.arg1);
  if (isGprLoc(dstLoc)) {
    if (dstLoc == loc1 && dstLoc != loc0) {
      if (isGprLoc(loc0)) emitImulRR(b, is64, dstLoc, loc0);
      else if (isSpillLoc(loc0)) emitImulRM(b, is64, dstLoc, GPR_RBP, locSpillOff(ctx, loc0));
      else if (isRematLoc(loc0) && fitsImm32(rematImm(ctx, inst.arg0))) {
        emitImulRRI(b, is64, dstLoc, dstLoc, rematImm(ctx, inst.arg0));
      } else {
        moveValToLoc(ctx, GPR_R11, inst.arg0, loc0, 0);
        emitImulRR(b, is64, dstLoc, GPR_R11);
      }
      return;
    }
    if (dstLoc != loc0) moveValToLoc(ctx, dstLoc, inst.arg0, loc0, 0);
    if (isGprLoc(loc1)) emitImulRR(b, is64, dstLoc, loc1);
    else if (isSpillLoc(loc1)) emitImulRM(b, is64, dstLoc, GPR_RBP, locSpillOff(ctx, loc1));
    else if (isRematLoc(loc1) && fitsImm32(rematImm(ctx, inst.arg1))) {
      emitImulRRI(b, is64, dstLoc, dstLoc, rematImm(ctx, inst.arg1));
    } else {
      moveValToLoc(ctx, GPR_R11, inst.arg1, loc1, 0);
      emitImulRR(b, is64, dstLoc, GPR_R11);
    }
  } else if (isSpillLoc(dstLoc)) {
    moveValToLoc(ctx, GPR_R11, inst.arg0, loc0, 0);
    if (isGprLoc(loc1)) emitImulRR(b, is64, GPR_R11, loc1);
    else if (isSpillLoc(loc1)) emitImulRM(b, is64, GPR_R11, GPR_RBP, locSpillOff(ctx, loc1));
    else if (isRematLoc(loc1)) {
      let imm1: i64 = rematImm(ctx, inst.arg1);
      if (fitsImm32(imm1)) {
        emitImulRRI(b, is64, GPR_R11, GPR_R11, imm1);
      } else {
        emitPushGpr(b, GPR_R10);
        emitConstI64Inst(ctx, GPR_R10, imm1);
        emitImulRR(b, is64, GPR_R11, GPR_R10);
        emitPopGpr(b, GPR_R10);
      }
    } else if (loc1 >= 0) {
      emitPushGpr(b, GPR_R10);
      emitLocMove(ctx, GPR_R10, loc1, 0);
      emitImulRR(b, is64, GPR_R11, GPR_R10);
      emitPopGpr(b, GPR_R10);
    }
    emitMovMR(b, GPR_RBP, -1, 1, locSpillOff(ctx, dstLoc), GPR_R11);
  }
}

@unsafe
function emitDivRemInst(ctx: EmitCtx, inst: SsaInst): void {
  let b: Buf = ctx.b;
  let dstLoc: i32 = valLoc(ctx, inst.dstVal);
  if (dstLoc < 0) return;

  let loc0: i32 = valLoc(ctx, inst.arg0);
  let loc1: i32 = valLoc(ctx, inst.arg1);
  let saveRax: bool = dstLoc != GPR_RAX;
  let saveRdx: bool = dstLoc != GPR_RDX;

  if (saveRax) emitPushGpr(b, GPR_RAX);
  if (saveRdx) emitPushGpr(b, GPR_RDX);

  // Move divisor into R11 before touching RAX/RDX, and dividend into RAX
  moveValToLoc(ctx, GPR_R11, inst.arg1, loc1, 0);
  if (loc0 != GPR_RAX) {
    moveValToLoc(ctx, GPR_RAX, inst.arg0, loc0, 0);
  }

  xByte(b, 0x48); xByte(b, 0x99); // cqo
  xByte(b, 0x49); xByte(b, 0xf7); xByte(b, 0xfb); // idiv r11

  let resReg: i32 = GPR_RDX if inst.op == OP_SREM else GPR_RAX;
  if (isGprLoc(dstLoc)) {
    if (dstLoc != resReg) emitMovRR(b, dstLoc, resReg);
  } else if (isSpillLoc(dstLoc)) {
    emitMovMR(b, GPR_RBP, -1, 1, locSpillOff(ctx, dstLoc), resReg);
  }

  if (saveRdx) emitPopGpr(b, GPR_RDX);
  if (saveRax) emitPopGpr(b, GPR_RAX);
}

@unsafe
function emitShiftInst(ctx: EmitCtx, inst: SsaInst): void {
  let f: SsaFunc = ctx.f;
  let b: Buf = ctx.b;
  let isSar: bool = inst.op == OP_ASHR;
  let dstLoc: i32 = valLoc(ctx, inst.dstVal);
  if (dstLoc < 0) return;
  let is64: i32 = 1 if is64BitType(inst.ty) else 0;

  let loc0: i32 = valLoc(ctx, inst.arg0);
  if (isConstI64Val(f, inst.arg1)) {
    let imm: i64 = f.valConstPtr[inst.arg1];
    if (imm >= (0i64) && imm < (64i64)) {
      if (isGprLoc(dstLoc)) {
        if (dstLoc != loc0) moveValToLoc(ctx, dstLoc, inst.arg0, loc0, 0);
        emitShiftImm(b, is64, isSar, dstLoc, imm as i32);
      } else if (isSpillLoc(dstLoc)) {
        moveValToLoc(ctx, GPR_R11, inst.arg0, loc0, 0);
        emitShiftImm(b, is64, isSar, GPR_R11, imm as i32);
        emitMovMR(b, GPR_RBP, -1, 1, locSpillOff(ctx, dstLoc), GPR_R11);
      }
      return;
    }
  }

  let loc1: i32 = valLoc(ctx, inst.arg1);
  moveValToLoc(ctx, GPR_R11, inst.arg0, loc0, 0);
  if (loc1 == GPR_RCX) {
    emitShiftCl(b, is64, isSar, GPR_R11);
  } else if (dstLoc == GPR_RCX) {
    moveValToLoc(ctx, GPR_RCX, inst.arg1, loc1, 0);
    emitShiftCl(b, is64, isSar, GPR_R11);
    emitMovRR(b, GPR_RCX, GPR_R11);
    return;
  } else {
    emitPushGpr(b, GPR_RCX);
    moveValToLoc(ctx, GPR_RCX, inst.arg1, loc1, 0);
    emitShiftCl(b, is64, isSar, GPR_R11);
    emitPopGpr(b, GPR_RCX);
  }
  emitLocMove(ctx, dstLoc, GPR_R11, 0);
}

@unsafe
function emitVecOrSseRR(b: Buf, isVec: i32, opByte: i32, dst: i32, src: i32): void {
  if (isVec == 2) emitVexPdRR(b, 1, opByte, dst, dst, src);
  else if (isVec != 0) emitSsePdRR(b, opByte, dst, src);
  else emitSseSdRR(b, opByte, dst, src);
}

@unsafe
function emitVecOrSseRM(b: Buf, isVec: i32, opByte: i32, dst: i32, base: i32, disp: i32): void {
  if (isVec == 2) emitVexPdRM(b, 1, opByte, dst, dst, base, disp);
  else if (isVec != 0) emitSsePdRM(b, opByte, dst, base, disp);
  else emitSseSdRM(b, opByte, dst, base, disp);
}

@unsafe
function emitSseBinInst(ctx: EmitCtx, inst: SsaInst, opByte: i32, isVec: i32): void {
  let b: Buf = ctx.b;
  let dstLoc: i32 = valLoc(ctx, inst.dstVal);
  if (dstLoc < 0) return;
  let loc0: i32 = valLoc(ctx, inst.arg0);
  let loc1: i32 = valLoc(ctx, inst.arg1);
  let isComm: bool = inst.op == OP_FADD || inst.op == OP_FMUL || inst.op == OP_VEC_ADD || inst.op == OP_VEC_MUL;

  if (isXmmLoc(dstLoc)) {
    let dx: i32 = dstLoc - LOC_XMM_BASE;
    if (dstLoc == loc1 && dstLoc != loc0) {
      if (isComm) {
        if (isXmmLoc(loc0)) {
          emitVecOrSseRR(b, isVec, opByte, dx, loc0 - LOC_XMM_BASE);
        } else if (isSpillLoc(loc0)) {
          emitVecOrSseRM(b, isVec, opByte, dx, GPR_RBP, locSpillOffVec(ctx, loc0, isVec));
        } else {
          moveValToLoc(ctx, LOC_XMM_BASE + XMM15, inst.arg0, loc0, isVec);
          emitVecOrSseRR(b, isVec, opByte, dx, XMM15);
        }
      } else {
        moveValToLoc(ctx, LOC_XMM_BASE + XMM15, inst.arg0, loc0, isVec);
        if (isVec == 2) {
          emitVexPdRR(b, 1, opByte, dx, XMM15, dx);
        } else if (isVec != 0) {
          emitSsePdRR(b, opByte, XMM15, dx);
          emitMovapdRR(b, dx, XMM15);
        } else {
          emitSseSdRR(b, opByte, XMM15, dx);
          emitMovsdRR(b, dx, XMM15);
        }
      }
      return;
    }

    if (dstLoc != loc0) moveValToLoc(ctx, dstLoc, inst.arg0, loc0, isVec);
    if (isXmmLoc(loc1)) {
      emitVecOrSseRR(b, isVec, opByte, dx, loc1 - LOC_XMM_BASE);
    } else if (isSpillLoc(loc1)) {
      emitVecOrSseRM(b, isVec, opByte, dx, GPR_RBP, locSpillOffVec(ctx, loc1, isVec));
    } else {
      moveValToLoc(ctx, LOC_XMM_BASE + XMM15, inst.arg1, loc1, isVec);
      emitVecOrSseRR(b, isVec, opByte, dx, XMM15);
    }
  } else {
    moveValToLoc(ctx, LOC_XMM_BASE + XMM15, inst.arg0, loc0, isVec);
    if (isXmmLoc(loc1)) {
      emitVecOrSseRR(b, isVec, opByte, XMM15, loc1 - LOC_XMM_BASE);
    } else if (isSpillLoc(loc1)) {
      emitVecOrSseRM(b, isVec, opByte, XMM15, GPR_RBP, locSpillOffVec(ctx, loc1, isVec));
    } else if (isRematLoc(loc1) || loc1 >= 0) {
      moveValToLoc(ctx, LOC_XMM_BASE + XMM14, inst.arg1, loc1, isVec);
      emitVecOrSseRR(b, isVec, opByte, XMM15, XMM14);
    }
    emitLocMove(ctx, dstLoc, LOC_XMM_BASE + XMM15, isVec);
  }
}

@unsafe
function emitFmaInst(ctx: EmitCtx, inst: SsaInst, isVec: i32): void {
  let b: Buf = ctx.b;
  let dstLoc: i32 = valLoc(ctx, inst.dstVal);
  if (dstLoc < 0) return;
  let loc0: i32 = valLoc(ctx, inst.arg0);
  let loc1: i32 = valLoc(ctx, inst.arg1);
  let loc2: i32 = valLoc(ctx, inst.arg2);

  if (isXmmLoc(dstLoc)) {
    let dx: i32 = dstLoc - LOC_XMM_BASE;
    let ax: i32 = 0;
    if (isXmmLoc(loc0) && (loc0 - LOC_XMM_BASE) != dx) {
      ax = loc0 - LOC_XMM_BASE;
    } else {
      moveValToLoc(ctx, LOC_XMM_BASE + XMM14, inst.arg0, loc0, isVec);
      ax = XMM14;
    }
    let bx: i32 = 0;
    if (isXmmLoc(loc1) && (loc1 - LOC_XMM_BASE) != dx) {
      bx = loc1 - LOC_XMM_BASE;
    } else if (loc1 == loc0 && ax == XMM14) {
      bx = XMM14;
    } else {
      moveValToLoc(ctx, LOC_XMM_BASE + XMM15, inst.arg1, loc1, isVec);
      bx = XMM15;
    }
    if (dstLoc != loc2) {
      moveValToLoc(ctx, dstLoc, inst.arg2, loc2, isVec);
    }
    emitVfmadd231RR(b, isVec, dx, ax, bx);
    return;
  }

  if (isXmmLoc(loc0) || isXmmLoc(loc1)) {
    let ax: i32 = 0;
    let bx: i32 = 0;
    if (isXmmLoc(loc0)) {
      ax = loc0 - LOC_XMM_BASE;
      if (isXmmLoc(loc1)) {
        bx = loc1 - LOC_XMM_BASE;
      } else {
        moveValToLoc(ctx, LOC_XMM_BASE + XMM14, inst.arg1, loc1, isVec);
        bx = XMM14;
      }
    } else {
      bx = loc1 - LOC_XMM_BASE;
      moveValToLoc(ctx, LOC_XMM_BASE + XMM14, inst.arg0, loc0, isVec);
      ax = XMM14;
    }
    moveValToLoc(ctx, LOC_XMM_BASE + XMM15, inst.arg2, loc2, isVec);
    emitVfmadd231RR(b, isVec, XMM15, ax, bx);
    emitLocMove(ctx, dstLoc, LOC_XMM_BASE + XMM15, isVec);
    return;
  }

  if (isSpillLoc(loc1)) {
    moveValToLoc(ctx, LOC_XMM_BASE + XMM14, inst.arg0, loc0, isVec);
    moveValToLoc(ctx, LOC_XMM_BASE + XMM15, inst.arg2, loc2, isVec);
    emitVfmadd231RM(b, isVec, XMM15, XMM14, GPR_RBP, locSpillOffVec(ctx, loc1, isVec));
    emitLocMove(ctx, dstLoc, LOC_XMM_BASE + XMM15, isVec);
    return;
  }

  moveValToLoc(ctx, LOC_XMM_BASE + XMM15, inst.arg0, loc0, isVec);
  moveValToLoc(ctx, LOC_XMM_BASE + XMM14, inst.arg1, loc1, isVec);
  emitVecOrSseRR(b, isVec, 0x59, XMM15, XMM14);

  if (isXmmLoc(loc2)) {
    emitVecOrSseRR(b, isVec, 0x58, XMM15, loc2 - LOC_XMM_BASE);
  } else if (isSpillLoc(loc2)) {
    emitVecOrSseRM(b, isVec, 0x58, XMM15, GPR_RBP, locSpillOffVec(ctx, loc2, isVec));
  } else {
    moveValToLoc(ctx, LOC_XMM_BASE + XMM14, inst.arg2, loc2, isVec);
    emitVecOrSseRR(b, isVec, 0x58, XMM15, XMM14);
  }
  emitLocMove(ctx, dstLoc, LOC_XMM_BASE + XMM15, isVec);
}

@unsafe
function emitCmpFlags(ctx: EmitCtx, inst: SsaInst): i32 {
  let f: SsaFunc = ctx.f;
  let b: Buf = ctx.b;
  let is64: i32 = 1 if inst.imm64 != (0i64) else 0;
  let cc: i32 = inst.aux;
  let loc0: i32 = valLoc(ctx, inst.arg0);
  let loc1: i32 = valLoc(ctx, inst.arg1);

  if (isConstI64Val(f, inst.arg1) && fitsImm32(f.valConstPtr[inst.arg1])) {
    let imm: i64 = f.valConstPtr[inst.arg1];
    if (isGprLoc(loc0)) {
      emitCmpRImm(b, is64, loc0, imm);
    } else if (isSpillLoc(loc0)) {
      emitCmpMImm(b, is64, GPR_RBP, locSpillOff(ctx, loc0), imm);
    } else {
      moveValToLoc(ctx, GPR_R11, inst.arg0, loc0, 0);
      emitCmpRImm(b, is64, GPR_R11, imm);
    }
  } else if (isConstI64Val(f, inst.arg0) && fitsImm32(f.valConstPtr[inst.arg0])) {
    let imm: i64 = f.valConstPtr[inst.arg0];
    cc = flipCmpCc(cc);
    if (isGprLoc(loc1)) {
      emitCmpRImm(b, is64, loc1, imm);
    } else if (isSpillLoc(loc1)) {
      emitCmpMImm(b, is64, GPR_RBP, locSpillOff(ctx, loc1), imm);
    } else {
      moveValToLoc(ctx, GPR_R11, inst.arg1, loc1, 0);
      emitCmpRImm(b, is64, GPR_R11, imm);
    }
  } else if (isGprLoc(loc0) && isGprLoc(loc1)) {
    emitCmpRR(b, is64, loc0, loc1);
  } else if (isGprLoc(loc0) && isSpillLoc(loc1)) {
    emitCmpRM(b, is64, loc0, GPR_RBP, locSpillOff(ctx, loc1));
  } else if (isSpillLoc(loc0) && isGprLoc(loc1)) {
    emitCmpMR(b, is64, GPR_RBP, locSpillOff(ctx, loc0), loc1);
  } else {
    moveValToLoc(ctx, GPR_R11, inst.arg0, loc0, 0);
    if (isSpillLoc(loc1)) {
      emitCmpRM(b, is64, GPR_R11, GPR_RBP, locSpillOff(ctx, loc1));
    } else if (isGprLoc(loc1)) {
      emitCmpRR(b, is64, GPR_R11, loc1);
    } else {
      emitPushGpr(b, GPR_R10);
      moveValToLoc(ctx, GPR_R10, inst.arg1, loc1, 0);
      emitCmpRR(b, is64, GPR_R11, GPR_R10);
      emitPopGpr(b, GPR_R10);
    }
  }
  return cc;
}

@unsafe
function emitCmpInst(ctx: EmitCtx, inst: SsaInst): void {
  let b: Buf = ctx.b;
  let dstLoc: i32 = valLoc(ctx, inst.dstVal);
  if (dstLoc < 0) return;

  let cc: i32 = emitCmpFlags(ctx, inst);
  let ccByte: i32 = mapIntSetCc(cc);
  if (isGprLoc(dstLoc)) {
    emitSetccR8(b, ccByte, dstLoc);
    emitMovzxR64R8(b, dstLoc, dstLoc);
  } else {
    emitSetccR8(b, ccByte, GPR_R11);
    emitMovzxR64R8(b, GPR_R11, GPR_R11);
    emitLocMove(ctx, dstLoc, GPR_R11, 0);
  }
}

@unsafe
function emitFcmpFlags(ctx: EmitCtx, inst: SsaInst): i32 {
  let b: Buf = ctx.b;
  let loc0: i32 = valLoc(ctx, inst.arg0);
  let loc1: i32 = valLoc(ctx, inst.arg1);
  if (isXmmLoc(loc0)) {
    let x0: i32 = loc0 - LOC_XMM_BASE;
    if (isXmmLoc(loc1)) {
      emitUcomisdRR(b, x0, loc1 - LOC_XMM_BASE);
    } else if (isSpillLoc(loc1)) {
      emitUcomisdRM(b, x0, GPR_RBP, locSpillOff(ctx, loc1));
    } else {
      moveValToLoc(ctx, LOC_XMM_BASE + XMM15, inst.arg1, loc1, 0);
      emitUcomisdRR(b, x0, XMM15);
    }
  } else {
    moveValToLoc(ctx, LOC_XMM_BASE + XMM15, inst.arg0, loc0, 0);
    if (isXmmLoc(loc1)) {
      emitUcomisdRR(b, XMM15, loc1 - LOC_XMM_BASE);
    } else if (isSpillLoc(loc1)) {
      emitUcomisdRM(b, XMM15, GPR_RBP, locSpillOff(ctx, loc1));
    } else {
      moveValToLoc(ctx, LOC_XMM_BASE + XMM14, inst.arg1, loc1, 0);
      emitUcomisdRR(b, XMM15, XMM14);
    }
  }
  return inst.aux;
}

@unsafe
function emitFcmpInst(ctx: EmitCtx, inst: SsaInst): void {
  let b: Buf = ctx.b;
  let dstLoc: i32 = valLoc(ctx, inst.dstVal);
  if (dstLoc < 0) return;

  let cc: i32 = emitFcmpFlags(ctx, inst);
  let ccByte: i32 = mapFloatSetCc(cc);
  if (isGprLoc(dstLoc)) {
    emitSetccR8(b, ccByte, dstLoc);
    emitMovzxR64R8(b, dstLoc, dstLoc);
  } else {
    emitSetccR8(b, ccByte, GPR_R11);
    emitMovzxR64R8(b, GPR_R11, GPR_R11);
    emitLocMove(ctx, dstLoc, GPR_R11, 0);
  }
}

@unsafe
function emitTestVal(ctx: EmitCtx, v: i32): void {
  let b: Buf = ctx.b;
  let loc: i32 = valLoc(ctx, v);
  let ty: i32 = ctx.f.valTypePtr[v];
  let is64: i32 = 1 if is64BitType(ty) else 0;
  if (isGprLoc(loc)) {
    emitTestRR(b, is64, loc, loc);
  } else if (isSpillLoc(loc)) {
    emitCmpMImm(b, is64, GPR_RBP, locSpillOff(ctx, loc), 0i64);
  } else {
    moveValToLoc(ctx, GPR_R11, v, loc, 0);
    emitTestRR(b, is64, GPR_R11, GPR_R11);
  }
}

@unsafe
function emitSelectInst(ctx: EmitCtx, inst: SsaInst): void {
  let b: Buf = ctx.b;
  let dstLoc: i32 = valLoc(ctx, inst.dstVal);
  if (dstLoc < 0) return;

  let locCond: i32 = valLoc(ctx, inst.arg0);
  let locT: i32 = valLoc(ctx, inst.arg1);
  let locF: i32 = valLoc(ctx, inst.arg2);
  let isVec: i32 = ctx.ra.valIsVecPtr[inst.dstVal];

  if (ctx.ra.valIsXmmPtr[inst.dstVal] != 0 || isXmmLoc(dstLoc) || isVec != 0) {
    emitTestVal(ctx, inst.arg0);
    xByte(b, 0x0f); xByte(b, 0x84); // jz rel32
    let pElse: i32 = xLen(b);
    xU32(b, 0);
    moveValToLoc(ctx, dstLoc, inst.arg1, locT, isVec);
    xByte(b, 0xe9); // jmp rel32
    let pEnd: i32 = xLen(b);
    xU32(b, 0);
    xPatch32(b, pElse, xLen(b) - (pElse + 4));
    moveValToLoc(ctx, dstLoc, inst.arg2, locF, isVec);
    xPatch32(b, pEnd, xLen(b) - (pEnd + 4));
    return;
  }

  emitTestVal(ctx, inst.arg0);
  if (isGprLoc(dstLoc) && dstLoc != locCond) {
    if (dstLoc == locT) {
      if (isGprLoc(locF)) emitCmovccRR(b, 0x44, dstLoc, locF);
      else if (isSpillLoc(locF)) emitCmovccRM(b, 0x44, dstLoc, GPR_RBP, locSpillOff(ctx, locF));
      else {
        if (isRematLoc(locF)) emitMovImm64KeepFlags(b, GPR_R11, rematImm(ctx, inst.arg2));
        else emitLocMove(ctx, GPR_R11, locF, 0);
        emitCmovccRR(b, 0x44, dstLoc, GPR_R11);
      }
      return;
    }
    if (dstLoc == locF) {
      if (isGprLoc(locT)) emitCmovccRR(b, 0x45, dstLoc, locT);
      else if (isSpillLoc(locT)) emitCmovccRM(b, 0x45, dstLoc, GPR_RBP, locSpillOff(ctx, locT));
      else {
        if (isRematLoc(locT)) emitMovImm64KeepFlags(b, GPR_R11, rematImm(ctx, inst.arg1));
        else emitLocMove(ctx, GPR_R11, locT, 0);
        emitCmovccRR(b, 0x45, dstLoc, GPR_R11);
      }
      return;
    }
    if (isRematLoc(locF)) emitMovImm64KeepFlags(b, dstLoc, rematImm(ctx, inst.arg2));
    else emitLocMove(ctx, dstLoc, locF, 0);
    if (isGprLoc(locT)) emitCmovccRR(b, 0x45, dstLoc, locT);
    else if (isSpillLoc(locT)) emitCmovccRM(b, 0x45, dstLoc, GPR_RBP, locSpillOff(ctx, locT));
    else {
      if (isRematLoc(locT)) emitMovImm64KeepFlags(b, GPR_R11, rematImm(ctx, inst.arg1));
      else emitLocMove(ctx, GPR_R11, locT, 0);
      emitCmovccRR(b, 0x45, dstLoc, GPR_R11);
    }
    return;
  }

  if (isRematLoc(locF)) emitMovImm64KeepFlags(b, GPR_R11, rematImm(ctx, inst.arg2));
  else emitLocMove(ctx, GPR_R11, locF, 0);
  if (isGprLoc(locT)) emitCmovccRR(b, 0x45, GPR_R11, locT);
  else if (isSpillLoc(locT)) emitCmovccRM(b, 0x45, GPR_R11, GPR_RBP, locSpillOff(ctx, locT));
  else if (isRematLoc(locT) || locT >= 0) {
    emitPushGpr(b, GPR_R10);
    if (isRematLoc(locT)) emitMovImm64KeepFlags(b, GPR_R10, rematImm(ctx, inst.arg1));
    else emitLocMove(ctx, GPR_R10, locT, 0);
    emitCmovccRR(b, 0x45, GPR_R11, GPR_R10);
    emitPopGpr(b, GPR_R10);
  }
  emitLocMove(ctx, dstLoc, GPR_R11, 0);
}

@unsafe
function emitLoadInst(ctx: EmitCtx, inst: SsaInst, addr: MemAddr): void {
  let b: Buf = ctx.b;
  let dstLoc: i32 = valLoc(ctx, inst.dstVal);
  if (dstLoc < 0) return;

  let memTy: i32 = inst.ty;
  let auxTy: i32 = inst.aux & 65535;
  if (auxTy != 0) memTy = auxTy;

  resolveMemAddr(ctx, inst.arg0, inst.arg1, (inst.aux >> 16) & 65535, inst.imm64, addr);

  if (memTy == TY_F64) {
    if (isXmmLoc(dstLoc)) {
      emitMovsdRM(b, dstLoc - LOC_XMM_BASE, addr.base, addr.idx, addr.scale, addr.disp);
    } else if (isGprLoc(dstLoc)) {
      emitMovRM(b, dstLoc, addr.base, addr.idx, addr.scale, addr.disp);
    } else {
      emitMovsdRM(b, XMM15, addr.base, addr.idx, addr.scale, addr.disp);
      emitLocMove(ctx, dstLoc, LOC_XMM_BASE + XMM15, 0);
    }
    return;
  }

  if (memTy == TY_F32) {
    let targetXmm: i32 = (dstLoc - LOC_XMM_BASE) if isXmmLoc(dstLoc) else XMM15;
    emitMovssRM(b, targetXmm, addr.base, addr.idx, addr.scale, addr.disp);
    emitCvtss2sdRR(b, targetXmm, targetXmm);
    if (!isXmmLoc(dstLoc)) {
      emitLocMove(ctx, dstLoc, LOC_XMM_BASE + XMM15, 0);
    }
    return;
  }

  let regDst: i32 = dstLoc if isGprLoc(dstLoc) else GPR_R11;
  if (memTy == TY_U8) {
    emitMovzxR32M8(b, regDst, addr.base, addr.idx, addr.scale, addr.disp);
  } else if (memTy == TY_I8) {
    emitMovsxR64M8(b, regDst, addr.base, addr.idx, addr.scale, addr.disp);
  } else if (memTy == TY_U16) {
    emitMovzxR32M16(b, regDst, addr.base, addr.idx, addr.scale, addr.disp);
  } else if (memTy == TY_I16) {
    emitMovsxR64M16(b, regDst, addr.base, addr.idx, addr.scale, addr.disp);
  } else if (memTy == TY_I64 || memTy == TY_U64) {
    emitMovRM(b, regDst, addr.base, addr.idx, addr.scale, addr.disp);
  } else if (memTy == TY_USIZE || memTy == TY_U32 || isPtrType(memTy) || memTy >= TY_STRUCT_BASE) {
    emitMovR32M(b, regDst, addr.base, addr.idx, addr.scale, addr.disp);
  } else {
    emitMovsxdRM(b, regDst, addr.base, addr.idx, addr.scale, addr.disp);
  }

  if (!isGprLoc(dstLoc)) {
    emitLocMove(ctx, dstLoc, GPR_R11, 0);
  }
}

@unsafe
function emitStoreInst(ctx: EmitCtx, inst: SsaInst, addr: MemAddr): void {
  let b: Buf = ctx.b;
  let memTy: i32 = inst.ty;
  let auxTy: i32 = inst.aux & 65535;
  if (auxTy != 0) memTy = auxTy;

  let valL: i32 = valLoc(ctx, inst.arg2);
  if (valL < 0 && !isRematLoc(valL)) return;

  resolveMemAddr(ctx, inst.arg0, inst.arg1, (inst.aux >> 16) & 65535, inst.imm64, addr);

  if (memTy == TY_F64) {
    if (isXmmLoc(valL)) {
      emitMovsdMR(b, addr.base, addr.idx, addr.scale, addr.disp, valL - LOC_XMM_BASE);
    } else if (isRematLoc(valL) && (addr.base == GPR_R11 || addr.idx == GPR_R11)) {
      emitPushGpr(b, GPR_R10);
      emitConstI64Inst(ctx, GPR_R10, rematImm(ctx, inst.arg2));
      emitMovqXR(b, XMM15, GPR_R10);
      emitPopGpr(b, GPR_R10);
      emitMovsdMR(b, addr.base, addr.idx, addr.scale, addr.disp, XMM15);
    } else {
      moveValToLoc(ctx, LOC_XMM_BASE + XMM15, inst.arg2, valL, 0);
      emitMovsdMR(b, addr.base, addr.idx, addr.scale, addr.disp, XMM15);
    }
    return;
  }

  if (memTy == TY_F32) {
    if (isXmmLoc(valL)) {
      emitCvtsd2ssRR(b, XMM15, valL - LOC_XMM_BASE);
    } else if (isRematLoc(valL) && (addr.base == GPR_R11 || addr.idx == GPR_R11)) {
      emitPushGpr(b, GPR_R10);
      emitConstI64Inst(ctx, GPR_R10, rematImm(ctx, inst.arg2));
      emitMovqXR(b, XMM15, GPR_R10);
      emitPopGpr(b, GPR_R10);
      emitCvtsd2ssRR(b, XMM15, XMM15);
    } else {
      moveValToLoc(ctx, LOC_XMM_BASE + XMM15, inst.arg2, valL, 0);
      emitCvtsd2ssRR(b, XMM15, XMM15);
    }
    emitMovssMR(b, addr.base, addr.idx, addr.scale, addr.disp, XMM15);
    return;
  }

  if (isRematLoc(valL)) {
    let imm: i64 = rematImm(ctx, inst.arg2);
    if (memTy == TY_U8 || memTy == TY_I8) {
      emitMovMImm8(b, addr.base, addr.idx, addr.scale, addr.disp, (imm as i32) & 255);
      return;
    } else if (memTy == TY_U16 || memTy == TY_I16) {
      emitMovMImm16(b, addr.base, addr.idx, addr.scale, addr.disp, (imm as i32) & 65535);
      return;
    } else if (memTy == TY_I64 || memTy == TY_U64) {
      if (fitsImm32(imm)) {
        emitMovMImm64(b, addr.base, addr.idx, addr.scale, addr.disp, imm as i32);
        return;
      }
    } else {
      emitMovMImm32(b, addr.base, addr.idx, addr.scale, addr.disp, imm as i32);
      return;
    }
  }

  let regSrc: i32 = valL;
  let needRestoreR10: bool = false;
  if (!isGprLoc(valL)) {
    if (addr.base != GPR_R11 && addr.idx != GPR_R11) {
      moveValToLoc(ctx, GPR_R11, inst.arg2, valL, 0);
      regSrc = GPR_R11;
    } else {
      // addr already holds R11; if it also uses R10, collapse addr into R11 via LEA first
      // so saving/clobbering R10 does not corrupt the index/base register.
      if (addr.base == GPR_R10 || addr.idx == GPR_R10) {
        emitLea(b, GPR_R11, addr.base, addr.idx, addr.scale, addr.disp);
        addr.base = GPR_R11;
        addr.idx = -1;
        addr.scale = 1;
        addr.disp = 0;
      }
      // addr already holds R11; save/restore R10 cleanly
      emitPushGpr(b, GPR_R10);
      moveValToLoc(ctx, GPR_R10, inst.arg2, valL, 0);
      regSrc = GPR_R10;
      needRestoreR10 = true;
    }
  }

  if (memTy == TY_U8 || memTy == TY_I8) {
    emitMovMR8(b, addr.base, addr.idx, addr.scale, addr.disp, regSrc);
  } else if (memTy == TY_U16 || memTy == TY_I16) {
    emitMovMR16(b, addr.base, addr.idx, addr.scale, addr.disp, regSrc);
  } else if (memTy == TY_I64 || memTy == TY_U64) {
    emitMovMR(b, addr.base, addr.idx, addr.scale, addr.disp, regSrc);
  } else {
    emitMovMR32(b, addr.base, addr.idx, addr.scale, addr.disp, regSrc);
  }

  if (needRestoreR10) {
    emitPopGpr(b, GPR_R10);
  }
}

@unsafe
function emitCallRegArgs(ctx: EmitCtx, argStart: i32, regArgs: i32): void {
  if (regArgs <= 0) return;
  let f: SsaFunc = ctx.f;
  let st: XState = ctx.st;
  ensurePcCap(ctx, regArgs);
  let pcN: i32 = 0;
  for (let i: i32 = 0; i < regArgs; i++) {
    let av: i32 = f.callArgsPtr[argStart + i];
    let sLoc: i32 = valLoc(ctx, av);
    if (isGprLoc(sLoc)) {
      ctx.pcDst[pcN] = abiParamGpr(st.abi, i);
      ctx.pcSrc[pcN] = sLoc;
      ctx.pcIsVec[pcN] = 0;
      pcN += 1;
    }
  }
  if (pcN > 0) emitParallelCopies(ctx, pcN);

  // Move XMM-resident, spilled, and rematerialized args into ABI GPRs (safe: all GPR sources already moved)
  for (let i: i32 = 0; i < regArgs; i++) {
    let av: i32 = f.callArgsPtr[argStart + i];
    let sLoc: i32 = valLoc(ctx, av);
    if (isRematLoc(sLoc)) {
      emitConstI64Inst(ctx, abiParamGpr(st.abi, i), rematImm(ctx, av));
    } else if (!isGprLoc(sLoc) && sLoc >= 0) {
      emitLocMove(ctx, abiParamGpr(st.abi, i), sLoc, 0);
    }
  }
}

@unsafe
function emitCallInst(ctx: EmitCtx, inst: SsaInst): void {
  let f: SsaFunc = ctx.f;
  let b: Buf = ctx.b;
  let st: XState = ctx.st;
  let argStart: i32 = inst.arg0;
  let argc: i32 = inst.arg1;
  let fnIdx: i32 = inst.aux;
  let maxReg: i32 = abiMaxRegArgs(st.abi);
  let stackArgs: i32 = (argc - maxReg) if argc > maxReg else 0;

  // 1. Push stack args in reverse order (before touching any reg arg)
  if (stackArgs > 0) {
    let si: i32 = argc - 1;
    while (si >= maxReg) {
      let av: i32 = f.callArgsPtr[argStart + si];
      let sLoc: i32 = valLoc(ctx, av);
      if (isRematLoc(sLoc)) {
        let imm: i64 = rematImm(ctx, av);
        if (fitsImm8(imm)) {
          xByte(b, 0x6a);
          xByte(b, (imm as i32) & 255);
        } else if (fitsImm32(imm)) {
          xByte(b, 0x68);
          xU32(b, imm as i32);
        } else {
          emitConstI64Inst(ctx, GPR_R11, imm);
          emitPushGpr(b, GPR_R11);
        }
      } else {
        loadValToGpr(ctx, av, GPR_R11);
        emitPushGpr(b, GPR_R11);
      }
      si -= 1;
    }
  }

  // 2-3. Move GPR, XMM, and spilled args into ABI GPRs
  let regArgs: i32 = argc if argc < maxReg else maxReg;
  emitCallRegArgs(ctx, argStart, regArgs);

  // 4. Emit builtin syscall or direct rel32 call
  if (fnIdx == BUILTIN_HOST_PRINT) {
    // mov rdx, rsi; mov rsi, rdi; mov edi, 1; mov eax, 1; syscall
    xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xf2);
    xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xfe);
    xByte(b, 0xbf); xU32(b, 1);
    xByte(b, 0xb8); xU32(b, 1);
    xByte(b, 0x0f); xByte(b, 0x05);
    return;
  }
  if (fnIdx == BUILTIN_HOST_EPRINT) {
    // mov rdx, rsi; mov rsi, rdi; mov edi, 2; mov eax, 1; syscall
    xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xf2);
    xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xfe);
    xByte(b, 0xbf); xU32(b, 2);
    xByte(b, 0xb8); xU32(b, 1);
    xByte(b, 0x0f); xByte(b, 0x05);
    return;
  }
  if (fnIdx == BUILTIN_HOST_EXIT) {
    xByte(b, 0xb8); xU32(b, 60);
    xByte(b, 0x0f); xByte(b, 0x05);
    return;
  }
  if (fnIdx == BUILTIN_HOST_TIME_NS) {
    xByte(b, 0xbf); xU32(b, 1); // mov edi, 1
    xByte(b, 0x48); xByte(b, 0x8d); xByte(b, 0x74); xByte(b, 0x24); xByte(b, 0xf0); // lea rsi, [rsp-16]
    xByte(b, 0xb8); xU32(b, 228); // mov eax, 228
    xByte(b, 0x0f); xByte(b, 0x05); // syscall
    xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x44); xByte(b, 0x24); xByte(b, 0xf0); // mov rax, [rsp-16]
    xByte(b, 0x48); xByte(b, 0x69); xByte(b, 0xc0); xU32(b, 1000000000); // imul rax, rax, 1000000000
    xByte(b, 0x48); xByte(b, 0x03); xByte(b, 0x44); xByte(b, 0x24); xByte(b, 0xf8); // add rax, [rsp-8]
  } else {
    if (st.abi == ABI_WIN64) {
      xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xec); xByte(b, 0x20); // sub rsp, 32
    }
    xByte(b, 0xe8); // call rel32
    let patchOff: i32 = xLen(b);
    xU32(b, 0);
    st.callFixups = addFixup(st.callFixups, patchOff, fnIdx);
    let cleanBytes: i32 = stackArgs * 8 + (32 if st.abi == ABI_WIN64 else 0);
    if (cleanBytes > 0) {
      if (cleanBytes <= 127) {
        xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xc4); xByte(b, cleanBytes);
      } else {
        xByte(b, 0x48); xByte(b, 0x81); xByte(b, 0xc4); xU32(b, cleanBytes);
      }
    }
  }

  // 5. Move return value from RAX into dstVal (including movq xmm_dst, rax if XMM)
  if (inst.dstVal >= 0 && inst.ty != TY_VOID) {
    let dLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dLoc >= 0 && dLoc != GPR_RAX) {
      emitLocMove(ctx, dLoc, GPR_RAX, 0);
    }
  }
}

// Emits all consecutive OP_PARAM instructions starting at firstInstId in block 0 as a parallel move.
// Returns the first non-OP_PARAM instruction id after them.
@unsafe
function emitEntryParams(ctx: EmitCtx, firstInstId: i32): i32 {
  let f: SsaFunc = ctx.f;
  let st: XState = ctx.st;
  let maxReg: i32 = abiMaxRegArgs(st.abi);
  let cur: i32 = firstInstId;
  let paramCount: i32 = 0;

  while (cur >= 0) {
    let inst: SsaInst = ssaInstPtr(f, cur) as SsaInst;
    if (inst.op != OP_PARAM) break;
    paramCount += 1;
    cur = inst.nextInst;
  }
  if (paramCount <= 0) return cur;

  ensurePcCap(ctx, paramCount);
  let pcN: i32 = 0;

  // Step 1: ABI GPR params whose dst is XMM or spill (cannot clobber any ABI GPR)
  let pCur: i32 = firstInstId;
  while (pCur != cur) {
    let inst: SsaInst = ssaInstPtr(f, pCur) as SsaInst;
    if ((inst.flags & IF_DEAD) == 0) {
      let pi: i32 = inst.aux;
      let dLoc: i32 = valLoc(ctx, inst.dstVal);
      if (dLoc >= 0 && pi >= 0 && pi < maxReg) {
        let srcGpr: i32 = abiParamGpr(st.abi, pi);
        if (isGprLoc(dLoc)) {
          ctx.pcDst[pcN] = dLoc;
          ctx.pcSrc[pcN] = srcGpr;
          ctx.pcIsVec[pcN] = 0;
          pcN += 1;
        } else {
          emitLocMove(ctx, dLoc, srcGpr, 0);
        }
      }
    }
    pCur = inst.nextInst;
  }

  // Step 2: ABI GPR params whose dst is GPR (parallel-copy safe)
  if (pcN > 0) emitParallelCopies(ctx, pcN);

  // Step 3: Stack params (pi >= maxReg)
  let baseReg: i32 = GPR_RBP if ctx.hasFrame != 0 else GPR_RSP;
  let baseOff: i32 = (48 if ctx.hasFrame != 0 else 40) if st.abi == ABI_WIN64 else (16 if ctx.hasFrame != 0 else 8);
  if (ctx.hasFrame == 0) {
    baseOff = baseOff + ctx.pushedGprCount * 8 + ctx.subBytes;
  }
  pCur = firstInstId;
  while (pCur != cur) {
    let inst: SsaInst = ssaInstPtr(f, pCur) as SsaInst;
    if ((inst.flags & IF_DEAD) == 0) {
      let pi: i32 = inst.aux;
      let dLoc: i32 = valLoc(ctx, inst.dstVal);
      if (dLoc >= 0 && pi >= maxReg) {
        let inOff: i32 = baseOff + (pi - maxReg) * 8;
        if (isGprLoc(dLoc)) {
          emitMovRM(ctx.b, dLoc, baseReg, -1, 1, inOff);
        } else if (isXmmLoc(dLoc)) {
          emitMovsdRM(ctx.b, dLoc - LOC_XMM_BASE, baseReg, -1, 1, inOff);
        } else if (isSpillLoc(dLoc)) {
          emitMovRM(ctx.b, GPR_R11, baseReg, -1, 1, inOff);
          emitMovMR(ctx.b, GPR_RBP, -1, 1, locSpillOff(ctx, dLoc), GPR_R11);
        }
      }
    }
    pCur = inst.nextInst;
  }

  return cur;
}

@unsafe
function emitSsaInst(ctx: EmitCtx, inst: SsaInst, addr: MemAddr): void {
  if ((inst.flags & IF_DEAD) != 0) return;
  let op: i32 = inst.op;
  let b: Buf = ctx.b;

  if (op == OP_NOP || op == OP_BLK_PARAM || op == OP_PARAM) return;

  if (op == OP_CONST_I64) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc >= 0) emitConstI64Inst(ctx, dstLoc, inst.imm64);
    return;
  }

  if (op == OP_CONST_F64) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc >= 0) emitConstF64Inst(ctx, dstLoc, inst.imm64);
    return;
  }

  if (op == OP_STR_ADDR) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let regDst: i32 = dstLoc if isGprLoc(dstLoc) else GPR_R11;
    emitRex(b, 1, regDst, 0, 0, false);
    xByte(b, 0x8d); // lea regDst, [rip + rel32]
    let pOff: i32 = emitRipRel32(b, regDst);
    ctx.st.strFixups = addStrFixup(ctx.st.strFixups, pOff, inst.imm64 as usize, inst.aux);
    if (!isGprLoc(dstLoc)) emitLocMove(ctx, dstLoc, GPR_R11, 0);
    return;
  }

  if (op == OP_COPY) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let srcLoc: i32 = valLoc(ctx, inst.arg0);
    let vk0: i32 = vecKind(ctx, inst.dstVal);
    let vk1: i32 = vecKind(ctx, inst.arg0);
    let isVec: i32 = vk0 if vk0 > vk1 else vk1;
    moveValToLoc(ctx, dstLoc, inst.arg0, srcLoc, isVec);
    return;
  }

  if (op == OP_ADD || op == OP_SUB || op == OP_AND || op == OP_OR || op == OP_XOR) {
    emitBinaryAlu(ctx, inst);
    return;
  }

  if (op == OP_MUL) {
    emitMulInst(ctx, inst);
    return;
  }

  if (op == OP_SDIV || op == OP_SREM) {
    emitDivRemInst(ctx, inst);
    return;
  }

  if (op == OP_SHL || op == OP_ASHR) {
    emitShiftInst(ctx, inst);
    return;
  }

  if (op == OP_NEG || op == OP_NOT) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let is64: i32 = 1 if is64BitType(inst.ty) else 0;
    let loc0: i32 = valLoc(ctx, inst.arg0);
    let ext: i32 = 3 if op == OP_NEG else 2;
    if (isGprLoc(dstLoc)) {
      if (dstLoc != loc0) moveValToLoc(ctx, dstLoc, inst.arg0, loc0, 0);
      emitUnaryF7(b, is64, ext, dstLoc);
    } else {
      moveValToLoc(ctx, GPR_R11, inst.arg0, loc0, 0);
      emitUnaryF7(b, is64, ext, GPR_R11);
      emitLocMove(ctx, dstLoc, GPR_R11, 0);
    }
    return;
  }

  if (op == OP_LNOT) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    emitTestVal(ctx, inst.arg0);
    let regDst: i32 = dstLoc if isGprLoc(dstLoc) else GPR_R11;
    emitSetccR8(b, 0x94, regDst);
    emitMovzxR64R8(b, regDst, regDst);
    if (!isGprLoc(dstLoc)) emitLocMove(ctx, dstLoc, GPR_R11, 0);
    return;
  }

  if (op == OP_FADD) { emitSseBinInst(ctx, inst, 0x58, 0); return; }
  if (op == OP_FSUB) { emitSseBinInst(ctx, inst, 0x5c, 0); return; }
  if (op == OP_FMUL) { emitSseBinInst(ctx, inst, 0x59, 0); return; }
  if (op == OP_FDIV) { emitSseBinInst(ctx, inst, 0x5e, 0); return; }
  if (op == OP_FMA)  { emitFmaInst(ctx, inst, 0); return; }

  if (op == OP_FNEG) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let loc0: i32 = valLoc(ctx, inst.arg0);
    emitXorpdRR(b, XMM15, XMM15);
    if (isXmmLoc(loc0)) emitSseSdRR(b, 0x5c, XMM15, loc0 - LOC_XMM_BASE);
    else if (isSpillLoc(loc0)) emitSseSdRM(b, 0x5c, XMM15, GPR_RBP, locSpillOff(ctx, loc0));
    else {
      moveValToLoc(ctx, LOC_XMM_BASE + XMM14, inst.arg0, loc0, 0);
      emitSseSdRR(b, 0x5c, XMM15, XMM14);
    }
    emitLocMove(ctx, dstLoc, LOC_XMM_BASE + XMM15, 0);
    return;
  }

  if (op == OP_CMP) { emitCmpInst(ctx, inst); return; }
  if (op == OP_FCMP) { emitFcmpInst(ctx, inst); return; }
  if (op == OP_SELECT) { emitSelectInst(ctx, inst); return; }

  if (op == OP_ITOF) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let loc0: i32 = valLoc(ctx, inst.arg0);
    let srcTy: i32 = inst.aux if inst.aux != 0 else ctx.f.valTypePtr[inst.arg0];
    let targetXmm: i32 = (dstLoc - LOC_XMM_BASE) if isXmmLoc(dstLoc) else XMM15;
    let isSigned32: bool = srcTy == TY_I32 || srcTy == TY_I8 || srcTy == TY_I16 || srcTy == TY_BOOL;
    let isUnsigned32: bool = srcTy == TY_U32 || srcTy == TY_U8 || srcTy == TY_U16;
    if (isUnsigned32) {
      // Zero-extend 32-bit unsigned into R11, then 64-bit cvtsi2sd
      if (isGprLoc(loc0)) emitMovR32R32(b, GPR_R11, loc0);
      else if (isSpillLoc(loc0)) emitMovR32M(b, GPR_R11, GPR_RBP, -1, 1, locSpillOff(ctx, loc0));
      else if (isRematLoc(loc0)) emitConstI64Inst(ctx, GPR_R11, rematImm(ctx, inst.arg0) & (0xffffffff as i64));
      else emitLocMove(ctx, GPR_R11, loc0, 0);
      emitCvtsi2sdRR(b, 1, targetXmm, GPR_R11);
    } else {
      let is64: i32 = 0 if isSigned32 else 1;
      if (isGprLoc(loc0)) emitCvtsi2sdRR(b, is64, targetXmm, loc0);
      else if (isSpillLoc(loc0)) emitCvtsi2sdRM(b, is64, targetXmm, GPR_RBP, locSpillOff(ctx, loc0));
      else {
        moveValToLoc(ctx, GPR_R11, inst.arg0, loc0, 0);
        emitCvtsi2sdRR(b, is64, targetXmm, GPR_R11);
      }
    }
    if (!isXmmLoc(dstLoc)) emitLocMove(ctx, dstLoc, LOC_XMM_BASE + XMM15, 0);
    return;
  }

  if (op == OP_FTOI) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let loc0: i32 = valLoc(ctx, inst.arg0);
    let dstTy: i32 = inst.ty if inst.ty != 0 else inst.aux;
    let is64: i32 = 1 if (dstTy == TY_I64 || dstTy == TY_U64 || dstTy == TY_USIZE) else 0;
    let regDst: i32 = dstLoc if isGprLoc(dstLoc) else GPR_R11;
    if (isXmmLoc(loc0)) emitCvttsd2siRR(b, is64, regDst, loc0 - LOC_XMM_BASE);
    else if (isSpillLoc(loc0)) emitCvttsd2siRM(b, is64, regDst, GPR_RBP, locSpillOff(ctx, loc0));
    else {
      moveValToLoc(ctx, LOC_XMM_BASE + XMM15, inst.arg0, loc0, 0);
      emitCvttsd2siRR(b, is64, regDst, XMM15);
    }
    if (dstTy == TY_I32) {
      // Sign-extend eax -> rax matching codegen.ms
      emitRex(b, 1, regDst, 0, regDst, false);
      xByte(b, 0x63);
      emitModRmReg(b, regDst, regDst);
    }
    if (!isGprLoc(dstLoc)) emitLocMove(ctx, dstLoc, GPR_R11, 0);
    return;
  }

  if (op == OP_SEXT) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let loc0: i32 = valLoc(ctx, inst.arg0);
    let srcTy: i32 = inst.aux;
    let regDst: i32 = dstLoc if isGprLoc(dstLoc) else GPR_R11;
    if (srcTy == TY_I8) {
      if (isGprLoc(loc0)) {
        emitRex(b, 1, regDst, 0, loc0, false);
        xByte(b, 0x0f); xByte(b, 0xbe);
        emitModRmReg(b, regDst, loc0);
      } else if (isSpillLoc(loc0)) {
        emitMovsxR64M8(b, regDst, GPR_RBP, -1, 1, locSpillOff(ctx, loc0));
      } else if (isRematLoc(loc0)) {
        let imm8s: i64 = (((rematImm(ctx, inst.arg0) as i32) << 24) >> 24) as i64;
        emitConstI64Inst(ctx, regDst, imm8s);
      } else {
        emitLocMove(ctx, regDst, loc0, 0);
      }
    } else if (srcTy == TY_I16) {
      if (isGprLoc(loc0)) {
        emitRex(b, 1, regDst, 0, loc0, false);
        xByte(b, 0x0f); xByte(b, 0xbf);
        emitModRmReg(b, regDst, loc0);
      } else if (isSpillLoc(loc0)) {
        emitMovsxR64M16(b, regDst, GPR_RBP, -1, 1, locSpillOff(ctx, loc0));
      } else if (isRematLoc(loc0)) {
        let imm16s: i64 = (((rematImm(ctx, inst.arg0) as i32) << 16) >> 16) as i64;
        emitConstI64Inst(ctx, regDst, imm16s);
      } else {
        emitLocMove(ctx, regDst, loc0, 0);
      }
    } else {
      if (isGprLoc(loc0)) {
        emitRex(b, 1, regDst, 0, loc0, false);
        xByte(b, 0x63);
        emitModRmReg(b, regDst, loc0);
      } else if (isSpillLoc(loc0)) {
        emitMovsxdRM(b, regDst, GPR_RBP, -1, 1, locSpillOff(ctx, loc0));
      } else if (isRematLoc(loc0)) {
        let imm32s: i64 = (rematImm(ctx, inst.arg0) as i32) as i64;
        emitConstI64Inst(ctx, regDst, imm32s);
      } else {
        emitLocMove(ctx, regDst, loc0, 0);
      }
    }
    if (!isGprLoc(dstLoc)) emitLocMove(ctx, dstLoc, GPR_R11, 0);
    return;
  }

  if (op == OP_LOAD) { emitLoadInst(ctx, inst, addr); return; }
  if (op == OP_STORE) { emitStoreInst(ctx, inst, addr); return; }

  if (op == OP_LOAD_GLOBAL) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    if (isXmmLoc(dstLoc)) {
      let dx: i32 = dstLoc - LOC_XMM_BASE;
      xByte(b, 0xf2);
      emitRex(b, 0, dx, 0, 0, false);
      xByte(b, 0x0f); xByte(b, 0x10);
      let pOff: i32 = emitRipRel32(b, dx);
      ctx.st.globalFixups = addFixup(ctx.st.globalFixups, pOff, inst.aux);
    } else {
      let regDst: i32 = dstLoc if isGprLoc(dstLoc) else GPR_R11;
      emitRex(b, 1, regDst, 0, 0, false);
      xByte(b, 0x8b);
      let pOff: i32 = emitRipRel32(b, regDst);
      ctx.st.globalFixups = addFixup(ctx.st.globalFixups, pOff, inst.aux);
      if (!isGprLoc(dstLoc)) emitLocMove(ctx, dstLoc, GPR_R11, 0);
    }
    return;
  }

  if (op == OP_STORE_GLOBAL) {
    let srcLoc: i32 = valLoc(ctx, inst.arg0);
    if (srcLoc < 0 && !isRematLoc(srcLoc)) return;
    if (isXmmLoc(srcLoc)) {
      let sx: i32 = srcLoc - LOC_XMM_BASE;
      xByte(b, 0xf2);
      emitRex(b, 0, sx, 0, 0, false);
      xByte(b, 0x0f); xByte(b, 0x11);
      let pOff: i32 = emitRipRel32(b, sx);
      ctx.st.globalFixups = addFixup(ctx.st.globalFixups, pOff, inst.aux);
    } else {
      let regSrc: i32 = srcLoc if isGprLoc(srcLoc) else GPR_R11;
      if (!isGprLoc(srcLoc)) moveValToLoc(ctx, GPR_R11, inst.arg0, srcLoc, 0);
      emitRex(b, 1, regSrc, 0, 0, false);
      xByte(b, 0x89);
      let pOff: i32 = emitRipRel32(b, regSrc);
      ctx.st.globalFixups = addFixup(ctx.st.globalFixups, pOff, inst.aux);
    }
    return;
  }

  if (op == OP_CALL) { emitCallInst(ctx, inst); return; }

  // SSE2 2-wide / AVX2 4-wide f64 Vector Opcodes
  if (op == OP_VEC_LOAD) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let vk: i32 = vecKind(ctx, inst.dstVal);
    if (vk == 0) vk = 1;
    resolveMemAddr(ctx, inst.arg0, inst.arg1, (inst.aux >> 16) & 65535, inst.imm64, addr);
    if (isXmmLoc(dstLoc)) {
      if (vk == 2) emitVmovupdRM(b, dstLoc - LOC_XMM_BASE, addr.base, addr.idx, addr.scale, addr.disp);
      else emitMovupdRM(b, dstLoc - LOC_XMM_BASE, addr.base, addr.idx, addr.scale, addr.disp);
    } else {
      if (vk == 2) emitVmovupdRM(b, XMM15, addr.base, addr.idx, addr.scale, addr.disp);
      else emitMovupdRM(b, XMM15, addr.base, addr.idx, addr.scale, addr.disp);
      emitLocMove(ctx, dstLoc, LOC_XMM_BASE + XMM15, vk);
    }
    return;
  }

  if (op == OP_VEC_STORE) {
    let valL: i32 = valLoc(ctx, inst.arg2);
    if (valL < 0 && !isRematLoc(valL)) return;
    let vk: i32 = vecKind(ctx, inst.arg2);
    if (vk == 0) vk = 1;
    resolveMemAddr(ctx, inst.arg0, inst.arg1, (inst.aux >> 16) & 65535, inst.imm64, addr);
    if (isXmmLoc(valL)) {
      if (vk == 2) emitVmovupdMR(b, addr.base, addr.idx, addr.scale, addr.disp, valL - LOC_XMM_BASE);
      else emitMovupdMR(b, addr.base, addr.idx, addr.scale, addr.disp, valL - LOC_XMM_BASE);
    } else if (isRematLoc(valL) && (addr.base == GPR_R11 || addr.idx == GPR_R11)) {
      emitPushGpr(b, GPR_R10);
      emitConstI64Inst(ctx, GPR_R10, rematImm(ctx, inst.arg2));
      emitMovqXR(b, XMM15, GPR_R10);
      emitPopGpr(b, GPR_R10);
      if (vk == 2) emitVmovupdMR(b, addr.base, addr.idx, addr.scale, addr.disp, XMM15);
      else emitMovupdMR(b, addr.base, addr.idx, addr.scale, addr.disp, XMM15);
    } else {
      moveValToLoc(ctx, LOC_XMM_BASE + XMM15, inst.arg2, valL, vk);
      if (vk == 2) emitVmovupdMR(b, addr.base, addr.idx, addr.scale, addr.disp, XMM15);
      else emitMovupdMR(b, addr.base, addr.idx, addr.scale, addr.disp, XMM15);
    }
    return;
  }

  if (op == OP_VEC_ADD) {
    let vk: i32 = vecKind(ctx, inst.dstVal);
    emitSseBinInst(ctx, inst, 0x58, vk if vk != 0 else 1);
    return;
  }
  if (op == OP_VEC_SUB) {
    let vk: i32 = vecKind(ctx, inst.dstVal);
    emitSseBinInst(ctx, inst, 0x5c, vk if vk != 0 else 1);
    return;
  }
  if (op == OP_VEC_MUL) {
    let vk: i32 = vecKind(ctx, inst.dstVal);
    emitSseBinInst(ctx, inst, 0x59, vk if vk != 0 else 1);
    return;
  }
  if (op == OP_VEC_MIN) {
    let vk: i32 = vecKind(ctx, inst.dstVal);
    emitSseBinInst(ctx, inst, 0x5d, vk if vk != 0 else 1);
    return;
  }
  if (op == OP_VEC_MAX) {
    let vk: i32 = vecKind(ctx, inst.dstVal);
    emitSseBinInst(ctx, inst, 0x5f, vk if vk != 0 else 1);
    return;
  }
  if (op == OP_VEC_FMA) {
    let vk: i32 = vecKind(ctx, inst.dstVal);
    emitFmaInst(ctx, inst, vk if vk != 0 else 1);
    return;
  }

  if (op == OP_VEC_SPLAT) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let vk: i32 = vecKind(ctx, inst.dstVal);
    if (vk == 0) vk = 1;
    let loc0: i32 = valLoc(ctx, inst.arg0);
    let targetXmm: i32 = (dstLoc - LOC_XMM_BASE) if isXmmLoc(dstLoc) else XMM15;
    if (dstLoc != loc0) moveValToLoc(ctx, LOC_XMM_BASE + targetXmm, inst.arg0, loc0, 0);
    if (vk == 2) emitVbroadcastsdRR(b, targetXmm, targetXmm);
    else emitUnpcklpdRR(b, targetXmm, targetXmm);
    if (!isXmmLoc(dstLoc)) emitLocMove(ctx, dstLoc, LOC_XMM_BASE + XMM15, vk);
    return;
  }

  if (op == OP_VEC_HADD) {
    let dstLoc: i32 = valLoc(ctx, inst.dstVal);
    if (dstLoc < 0) return;
    let loc0: i32 = valLoc(ctx, inst.arg0);
    let srcVk: i32 = vecKind(ctx, inst.arg0);
    let targetXmm: i32 = (dstLoc - LOC_XMM_BASE) if isXmmLoc(dstLoc) else XMM14;
    if (srcVk == 2) {
      if (isXmmLoc(loc0)) {
        let srcYmm: i32 = loc0 - LOC_XMM_BASE;
        emitVextractf128RR(b, XMM15, srcYmm, 1);
        emitVexPdRR(b, 0, 0x58, targetXmm, srcYmm, XMM15);
      } else {
        moveValToLoc(ctx, LOC_XMM_BASE + targetXmm, inst.arg0, loc0, 2);
        emitVextractf128RR(b, XMM15, targetXmm, 1);
        emitVexPdRR(b, 0, 0x58, targetXmm, targetXmm, XMM15);
      }
      emitVexPdRR(b, 0, 0x7c, targetXmm, targetXmm, targetXmm);
      if (!isXmmLoc(dstLoc)) emitLocMove(ctx, dstLoc, LOC_XMM_BASE + XMM14, 0);
      return;
    }
    if (dstLoc != loc0) moveValToLoc(ctx, LOC_XMM_BASE + targetXmm, inst.arg0, loc0, 1);
    emitMovapdRR(b, XMM15, targetXmm);
    emitUnpckhpdRR(b, XMM15, XMM15);
    emitSseSdRR(b, 0x58, targetXmm, XMM15);
    if (!isXmmLoc(dstLoc)) emitLocMove(ctx, dstLoc, LOC_XMM_BASE + XMM14, 0);
    return;
  }
}

// ---------- Fusion & Use-Count Analysis ----------

@unsafe
function computeSsaUseCounts(f: SsaFunc, orderCount: i32): ptr<i32> {
  let vc: i32 = f.valCount if f.valCount > 0 else 1;
  let cnt: ptr<i32> = alloc(vc * 4) as ptr<i32>;
  for (let i: i32 = 0; i < vc; i++) cnt[i] = 0;

  for (let ri: i32 = 0; ri < orderCount; ri++) {
    let bId: i32 = f.rpoPtr[ri] if f.rpoCount > 0 else ri;
    let blk: SsaBlock = ssaBlockPtr(f, bId) as SsaBlock;
    let instId: i32 = blk.firstInst;
    while (instId >= 0) {
      let inst: SsaInst = ssaInstPtr(f, instId) as SsaInst;
      if (inst.op != OP_NOP && (inst.flags & IF_DEAD) == 0) {
        if (inst.op == OP_CALL) {
          for (let k: i32 = 0; k < inst.arg1; k++) {
            let av: i32 = f.callArgsPtr[inst.arg0 + k];
            if (av >= 0 && av < f.valCount) cnt[av] += 1;
          }
        } else {
          if (inst.arg0 >= 0 && inst.arg0 < f.valCount) cnt[inst.arg0] += 1;
          if (inst.arg1 >= 0 && inst.arg1 < f.valCount) cnt[inst.arg1] += 1;
          if (inst.arg2 >= 0 && inst.arg2 < f.valCount) cnt[inst.arg2] += 1;
        }
      }
      instId = inst.nextInst;
    }
    if (blk.termOp == TERM_BR && blk.condVal >= 0 && blk.condVal < f.valCount) {
      cnt[blk.condVal] += 1;
    }
    if (blk.termOp == TERM_RET && blk.retVal >= 0 && blk.retVal < f.valCount) {
      cnt[blk.retVal] += 1;
    }
    for (let k: i32 = 0; k < blk.jmpArg0Count; k++) {
      let av: i32 = f.jmpArgsPtr[blk.jmpArg0Start + k];
      if (av >= 0 && av < f.valCount) cnt[av] += 1;
    }
    for (let k: i32 = 0; k < blk.jmpArg1Count; k++) {
      let av: i32 = f.jmpArgsPtr[blk.jmpArg1Start + k];
      if (av >= 0 && av < f.valCount) cnt[av] += 1;
    }
  }
  return cnt;
}

@unsafe
function findLastLiveInst(f: SsaFunc, blk: SsaBlock): i32 {
  let lastId: i32 = -1;
  let cur: i32 = blk.firstInst;
  while (cur >= 0) {
    let inst: SsaInst = ssaInstPtr(f, cur) as SsaInst;
    if (inst.op != OP_NOP && (inst.flags & IF_DEAD) == 0) {
      lastId = cur;
    }
    cur = inst.nextInst;
  }
  return lastId;
}

@unsafe
function analyzeBlockFusions(ctx: EmitCtx, orderCount: i32): void {
  let f: SsaFunc = ctx.f;
  let useCounts: ptr<i32> = computeSsaUseCounts(f, orderCount);
  let maxReg: i32 = abiMaxRegArgs(ctx.st.abi);

  for (let ri: i32 = 0; ri < orderCount; ri++) {
    let bId: i32 = f.rpoPtr[ri] if f.rpoCount > 0 else ri;
    let blk: SsaBlock = ssaBlockPtr(f, bId) as SsaBlock;
    let lastId: i32 = findLastLiveInst(f, blk);
    if (lastId < 0) continue;

    let lastInst: SsaInst = ssaInstPtr(f, lastId) as SsaInst;
    if (
      blk.termOp == TERM_BR &&
      blk.condVal >= 0 &&
      blk.condVal < f.valCount &&
      useCounts[blk.condVal] == 1 &&
      f.valDefInstPtr[blk.condVal] == lastId
    ) {
      if (
        (lastInst.op == OP_CMP || lastInst.op == OP_FCMP) &&
        lastInst.blockId == blk.id &&
        (lastInst.flags & IF_DEAD) == 0
      ) {
        ctx.instFused[lastId] = 1;
        ctx.blkFusedInst[bId] = lastId;
      }
    } else if (
      blk.termOp == TERM_RET &&
      blk.retVal >= 0 &&
      blk.retVal < f.valCount &&
      useCounts[blk.retVal] == 1 &&
      f.valDefInstPtr[blk.retVal] == lastId
    ) {
      if (
        lastInst.op == OP_CALL &&
        lastInst.blockId == blk.id &&
        (lastInst.flags & IF_DEAD) == 0 &&
        lastInst.aux >= 0 &&
        lastInst.arg1 >= 0 &&
        lastInst.arg1 <= maxReg &&
        ctx.ra.valIsVecPtr[blk.retVal] == 0
      ) {
        ctx.instFused[lastId] = 1;
        ctx.blkFusedInst[bId] = lastId;
      }
    }
  }
}

// ---------- Terminator Emitter ----------

@unsafe
function emitTerminator(ctx: EmitCtx, blk: SsaBlock, nextBlkId: i32): void {
  let term: i32 = blk.termOp;
  let b: Buf = ctx.b;

  if (term == TERM_JMP) {
    emitEdgeCopies(ctx, blk.succ0, blk.jmpArg0Start, blk.jmpArg0Count);
    if (blk.succ0 != nextBlkId) {
      emitJmpBlk(ctx, blk.succ0);
    }
    return;
  }

  if (term == TERM_BR) {
    let hasThenCopies: bool = edgeHasNonTrivialCopy(ctx, blk.succ0, blk.jmpArg0Start, blk.jmpArg0Count);
    let hasElseCopies: bool = edgeHasNonTrivialCopy(ctx, blk.succ1, blk.jmpArg1Start, blk.jmpArg1Count);

    let jccThen: i32 = 0x85; // jnz (default for unfused test val, val)
    let fusedId: i32 = ctx.blkFusedInst[blk.id];
    if (fusedId >= 0) {
      let cmpInst: SsaInst = ssaInstPtr(ctx.f, fusedId) as SsaInst;
      if (cmpInst.op == OP_CMP) {
        let cc: i32 = emitCmpFlags(ctx, cmpInst);
        jccThen = mapIntSetCc(cc) - 0x10;
      } else {
        let cc: i32 = emitFcmpFlags(ctx, cmpInst);
        jccThen = mapFloatSetCc(cc) - 0x10;
      }
    } else {
      emitTestVal(ctx, blk.condVal);
    }
    let jccElse: i32 = jccThen ^ 1;

    if (!hasThenCopies && !hasElseCopies) {
      if (blk.succ0 == nextBlkId) {
        emitJccBlk(ctx, jccElse, blk.succ1); // branch to succ1 when false, fallthrough succ0
      } else if (blk.succ1 == nextBlkId) {
        emitJccBlk(ctx, jccThen, blk.succ0); // branch to succ0 when true, fallthrough succ1
      } else {
        emitJccBlk(ctx, jccThen, blk.succ0);
        emitJmpBlk(ctx, blk.succ1);
      }
      return;
    }

    if (!hasThenCopies) {
      emitJccBlk(ctx, jccThen, blk.succ0);
      emitEdgeCopies(ctx, blk.succ1, blk.jmpArg1Start, blk.jmpArg1Count);
      if (blk.succ1 != nextBlkId) emitJmpBlk(ctx, blk.succ1);
      return;
    }

    if (!hasElseCopies) {
      emitJccBlk(ctx, jccElse, blk.succ1);
      emitEdgeCopies(ctx, blk.succ0, blk.jmpArg0Start, blk.jmpArg0Count);
      if (blk.succ0 != nextBlkId) emitJmpBlk(ctx, blk.succ0);
      return;
    }

    // Both edges have non-trivial parallel copies: branch on jccElse FIRST before running edge copies
    xByte(b, 0x0f); xByte(b, jccElse);
    let pElseStub: i32 = xLen(b);
    xU32(b, 0);
    emitEdgeCopies(ctx, blk.succ0, blk.jmpArg0Start, blk.jmpArg0Count);
    emitJmpBlk(ctx, blk.succ0);
    xPatch32(b, pElseStub, xLen(b) - (pElseStub + 4));
    emitEdgeCopies(ctx, blk.succ1, blk.jmpArg1Start, blk.jmpArg1Count);
    if (blk.succ1 != nextBlkId) emitJmpBlk(ctx, blk.succ1);
    return;
  }

  if (term == TERM_RET) {
    let fusedId: i32 = ctx.blkFusedInst[blk.id];
    if (fusedId >= 0) {
      let callInst: SsaInst = ssaInstPtr(ctx.f, fusedId) as SsaInst;
      emitCallRegArgs(ctx, callInst.arg0, callInst.arg1);
      emitEpilogueRestore(ctx);
      xByte(b, 0xe9); // jmp rel32 (tail call)
      let patchOff: i32 = xLen(b);
      xU32(b, 0);
      ctx.st.callFixups = addFixup(ctx.st.callFixups, patchOff, callInst.aux);
      return;
    }
    if (blk.retVal >= 0) {
      let rLoc: i32 = valLoc(ctx, blk.retVal);
      if (isRematLoc(rLoc)) {
        emitConstI64Inst(ctx, GPR_RAX, rematImm(ctx, blk.retVal));
      } else if (rLoc >= 0 && rLoc != GPR_RAX) {
        emitLocMove(ctx, GPR_RAX, rLoc, 0);
      }
    }
    emitEpilogue(ctx);
    return;
  }

  if (term == TERM_UNREACHABLE) {
    xByte(b, 0x0f); xByte(b, 0x0b); // ud2
    return;
  }

  // TERM_NONE fallback
  emitEpilogue(ctx);
}

// ---------- Shrink-Wrapping Helpers ----------

@unsafe
function isShrinkWrapParam(ctx: EmitCtx, v: i32, maxReg: i32): bool {
  let f: SsaFunc = ctx.f;
  if (v < 0 || v >= f.valCount) return false;
  let defId: i32 = f.valDefInstPtr[v];
  if (defId < 0 || defId >= f.instCount) return false;
  let inst: SsaInst = ssaInstPtr(f, defId) as SsaInst;
  if (inst.op != OP_PARAM || (inst.flags & IF_DEAD) != 0) return false;
  if (inst.aux < 0 || inst.aux >= maxReg) return false;
  if (isFloatScalarType(f.valTypePtr[v]) || ctx.ra.valIsXmmPtr[v] != 0 || vecKind(ctx, v) != 0) {
    return false;
  }
  return true;
}

@unsafe
function isShrinkWrapConst32(ctx: EmitCtx, v: i32): bool {
  return v >= 0 && v < ctx.f.valCount && isRematLoc(valLoc(ctx, v)) && isConstI64Val(ctx.f, v) && fitsImm32(rematImm(ctx, v));
}

@unsafe
function isShrinkWrapFastRetBlock(ctx: EmitCtx, blkId: i32, edgeArgCount: i32, maxReg: i32): bool {
  let f: SsaFunc = ctx.f;
  if (blkId < 0 || blkId >= f.blockCount || edgeArgCount != 0) return false;
  let blk: SsaBlock = ssaBlockPtr(f, blkId) as SsaBlock;
  if (blk.predCount != 1 || blk.termOp != TERM_RET) return false;

  let cur: i32 = blk.firstInst;
  while (cur >= 0) {
    let inst: SsaInst = ssaInstPtr(f, cur) as SsaInst;
    if ((inst.flags & IF_DEAD) == 0 && inst.op != OP_NOP) {
      if (inst.op != OP_CONST_I64 || !isRematLoc(valLoc(ctx, inst.dstVal))) {
        return false;
      }
    }
    cur = inst.nextInst;
  }

  if (blk.retVal >= 0) {
    if (!isShrinkWrapParam(ctx, blk.retVal, maxReg) && !isShrinkWrapConst32(ctx, blk.retVal)) {
      return false;
    }
  }
  return true;
}

@unsafe
function findShrinkWrapCmp(ctx: EmitCtx, b0: SsaBlock, maxReg: i32): i32 {
  let f: SsaFunc = ctx.f;
  if (b0.predCount != 0 || b0.termOp != TERM_BR) return -1;
  if (b0.condVal < 0 || b0.condVal >= f.valCount) return -1;
  if (b0.succ0 < 0 || b0.succ0 == b0.id || b0.succ1 < 0 || b0.succ1 == b0.id || b0.succ0 == b0.succ1) {
    return -1;
  }

  let cmpInstId: i32 = -1;
  let cur: i32 = b0.firstInst;
  while (cur >= 0) {
    let inst: SsaInst = ssaInstPtr(f, cur) as SsaInst;
    if ((inst.flags & IF_DEAD) == 0 && inst.op != OP_NOP) {
      if (inst.op == OP_PARAM) {
        if (!isShrinkWrapParam(ctx, inst.dstVal, maxReg)) return -1;
      } else if (inst.op == OP_CONST_I64) {
        if (!isRematLoc(valLoc(ctx, inst.dstVal))) return -1;
      } else if (inst.op == OP_CMP) {
        if (cmpInstId >= 0 || inst.dstVal != b0.condVal) return -1;
        if (!isShrinkWrapParam(ctx, inst.arg0, maxReg) && !isShrinkWrapConst32(ctx, inst.arg0)) return -1;
        if (!isShrinkWrapParam(ctx, inst.arg1, maxReg) && !isShrinkWrapConst32(ctx, inst.arg1)) return -1;
        cmpInstId = cur;
      } else {
        return -1;
      }
    }
    cur = inst.nextInst;
  }

  if (cmpInstId < 0 || ctx.blkFusedInst[b0.id] != cmpInstId) return -1;
  return cmpInstId;
}

@unsafe
function emitShrinkWrappedFn(
  ctx: EmitCtx,
  b0: SsaBlock,
  cmpInstId: i32,
  fastRetBlk: i32,
  slowBlk: i32,
  fastOnTrue: bool,
  orderCount: i32,
  addr: MemAddr
): void {
  let f: SsaFunc = ctx.f;
  let st: XState = ctx.st;
  let b: Buf = ctx.b;
  ctx.blkOffsets[b0.id] = xLen(b);

  // Emit entry guard OP_CMP directly against incoming ABI argument registers
  let cmpInst: SsaInst = ssaInstPtr(f, cmpInstId) as SsaInst;
  let is64: i32 = 1 if cmpInst.imm64 != (0i64) else 0;
  let cc: i32 = cmpInst.aux;
  let arg0: i32 = cmpInst.arg0;
  let arg1: i32 = cmpInst.arg1;

  if (isShrinkWrapConst32(ctx, arg1)) {
    let imm1: i64 = rematImm(ctx, arg1);
    if (isShrinkWrapParam(ctx, arg0, abiMaxRegArgs(st.abi))) {
      let p0: SsaInst = ssaInstPtr(f, f.valDefInstPtr[arg0]) as SsaInst;
      emitCmpRImm(b, is64, abiParamGpr(st.abi, p0.aux), imm1);
    } else {
      emitConstI64Inst(ctx, GPR_R11, rematImm(ctx, arg0));
      emitCmpRImm(b, is64, GPR_R11, imm1);
    }
  } else if (isShrinkWrapConst32(ctx, arg0)) {
    let imm0: i64 = rematImm(ctx, arg0);
    cc = flipCmpCc(cc);
    let p1: SsaInst = ssaInstPtr(f, f.valDefInstPtr[arg1]) as SsaInst;
    emitCmpRImm(b, is64, abiParamGpr(st.abi, p1.aux), imm0);
  } else {
    let p0: SsaInst = ssaInstPtr(f, f.valDefInstPtr[arg0]) as SsaInst;
    let p1: SsaInst = ssaInstPtr(f, f.valDefInstPtr[arg1]) as SsaInst;
    emitCmpRR(b, is64, abiParamGpr(st.abi, p0.aux), abiParamGpr(st.abi, p1.aux));
  }

  let jccThen: i32 = mapIntSetCc(cc) - 0x10;
  let jccFast: i32 = jccThen if fastOnTrue else (jccThen ^ 1);
  emitJccBlk(ctx, jccFast, fastRetBlk);

  // Slow path: run full prologue + entry param moves, then fall through into slowBlk
  emitPrologue(ctx);
  if (b0.firstInst >= 0) {
    let first: SsaInst = ssaInstPtr(f, b0.firstInst) as SsaInst;
    if (first.op == OP_PARAM) {
      emitEntryParams(ctx, b0.firstInst);
    }
  }

  let firstSlowBlk: i32 = -1;
  for (let ri: i32 = 1; ri < orderCount; ri++) {
    let candId: i32 = f.rpoPtr[ri] if f.rpoCount > 0 else ri;
    if (candId != fastRetBlk) {
      firstSlowBlk = candId;
      break;
    }
  }
  if (slowBlk != firstSlowBlk) {
    emitJmpBlk(ctx, slowBlk);
  }

  for (let ri: i32 = 1; ri < orderCount; ri++) {
    let bId: i32 = f.rpoPtr[ri] if f.rpoCount > 0 else ri;
    if (bId == fastRetBlk) continue;

    let nextBlkId: i32 = -1;
    let nri: i32 = ri + 1;
    while (nri < orderCount) {
      let cand: i32 = f.rpoPtr[nri] if f.rpoCount > 0 else nri;
      if (cand != fastRetBlk) {
        nextBlkId = cand;
        break;
      }
      nri += 1;
    }
    if (nextBlkId < 0) nextBlkId = fastRetBlk;

    ctx.blkOffsets[bId] = xLen(b);
    let blk: SsaBlock = ssaBlockPtr(f, bId) as SsaBlock;
    let curInst: i32 = blk.firstInst;
    while (curInst >= 0) {
      let inst: SsaInst = ssaInstPtr(f, curInst) as SsaInst;
      if (ctx.instFused[curInst] == 0) {
        emitSsaInst(ctx, inst, addr);
      }
      curInst = inst.nextInst;
    }
    emitTerminator(ctx, blk, nextBlkId);
  }

  // Fast early-return block at function tail (no prologue/epilogue)
  ctx.blkOffsets[fastRetBlk] = xLen(b);
  let fastBlk: SsaBlock = ssaBlockPtr(f, fastRetBlk) as SsaBlock;
  if (fastBlk.retVal >= 0) {
    if (isShrinkWrapConst32(ctx, fastBlk.retVal)) {
      emitConstI64Inst(ctx, GPR_RAX, rematImm(ctx, fastBlk.retVal));
    } else {
      let pDef: SsaInst = ssaInstPtr(f, f.valDefInstPtr[fastBlk.retVal]) as SsaInst;
      let srcGpr: i32 = abiParamGpr(st.abi, pDef.aux);
      if (srcGpr != GPR_RAX) {
        emitLocMove(ctx, GPR_RAX, srcGpr, 0);
      }
    }
  }
  xByte(b, 0xc3); // ret
}

// ---------- Public Entry Point ----------

@unsafe
export function emitSsaFnX64Ex(st: XState, ssaFnPtr: usize, raPtr: usize, preserveAll: i32): void {
  if (ssaFnPtr == 0 || raPtr == 0) return;
  let f: SsaFunc = ssaFnPtr as SsaFunc;
  let ra: RegAllocResult = raPtr as RegAllocResult;
  let b: Buf = st.buf;

  let effXmmMask: i32 = (ra.usedXmmCalleeMask & 0x3fc0) if st.abi == ABI_WIN64 else 0;
  let savedXmms: ptr<i32> = alloc(8 * 4) as ptr<i32>;
  let savedXmmCount: i32 = 0;
  if (st.abi == ABI_WIN64) {
    for (let x: i32 = 6; x <= 13; x++) {
      if ((effXmmMask & (1 << x)) != 0) {
        savedXmms[savedXmmCount] = x;
        savedXmmCount += 1;
      }
    }
  }

  let noFrame: bool = ra.hasCalls == 0 && ra.spillSlotCount == 0 && savedXmmCount == 0;
  let allowedGprMask: i32 = (1 << GPR_RBX) | (1 << GPR_R12) | (1 << GPR_R13) | (1 << GPR_R14) | (1 << GPR_R15);
  if (noFrame) {
    allowedGprMask = allowedGprMask | (1 << GPR_RBP);
  }
  let effGprMask: i32 = ra.usedCalleeSavedMask & allowedGprMask;

  let pushedGprs: ptr<i32> = alloc(16 * 4) as ptr<i32>;
  let pushedCount: i32 = 0;
  if ((effGprMask & (1 << GPR_RBP)) != 0) { pushedGprs[pushedCount] = GPR_RBP; pushedCount += 1; }
  if ((effGprMask & (1 << GPR_R12)) != 0) { pushedGprs[pushedCount] = GPR_R12; pushedCount += 1; }
  if ((effGprMask & (1 << GPR_R13)) != 0) { pushedGprs[pushedCount] = GPR_R13; pushedCount += 1; }
  if ((effGprMask & (1 << GPR_R14)) != 0) { pushedGprs[pushedCount] = GPR_R14; pushedCount += 1; }
  if ((effGprMask & (1 << GPR_R15)) != 0) { pushedGprs[pushedCount] = GPR_R15; pushedCount += 1; }
  if ((effGprMask & (1 << GPR_RBX)) != 0) { pushedGprs[pushedCount] = GPR_RBX; pushedCount += 1; }
  if (preserveAll != 0) {
    pushedGprs[pushedCount] = GPR_RCX; pushedCount += 1;
    pushedGprs[pushedCount] = GPR_RDX; pushedCount += 1;
    pushedGprs[pushedCount] = GPR_RSI; pushedCount += 1;
    pushedGprs[pushedCount] = GPR_RDI; pushedCount += 1;
    pushedGprs[pushedCount] = GPR_R8; pushedCount += 1;
    pushedGprs[pushedCount] = GPR_R9; pushedCount += 1;
    pushedGprs[pushedCount] = GPR_R10; pushedCount += 1;
    pushedGprs[pushedCount] = GPR_R11; pushedCount += 1;
  }

  let gprBytes: i32 = pushedCount * 8;
  let spillBytes: i32 = ra.spillSlotCount * 8;
  let xmmBytes: i32 = savedXmmCount * 16;
  let totalFrame: i32 = gprBytes + spillBytes + xmmBytes;
  let alignedTotal: i32 = (totalFrame + 15) & ~15;
  let subBytes: i32 = 0 if noFrame else (alignedTotal - gprBytes);
  if (subBytes < 0) subBytes = 0;

  let ctxPtr: usize = alloc(sizeof(EmitCtx));
  let ctx: EmitCtx = ctxPtr as EmitCtx;
  ctx.st = st;
  ctx.b = b;
  ctx.f = f;
  ctx.ra = ra;
  ctx.hasFrame = 0 if noFrame else 1;
  ctx.preserveAll = preserveAll;
  ctx.pushedGprCount = pushedCount;
  ctx.pushedGprs = pushedGprs;
  ctx.savedXmmCount = savedXmmCount;
  ctx.savedXmms = savedXmms;
  ctx.subBytes = subBytes;
  ctx.spillBaseOff = gprBytes;
  ctx.xmmSaveBaseOff = gprBytes + spillBytes;

  let nBlks: i32 = f.blockCount if f.blockCount > 0 else 1;
  ctx.blkOffsets = alloc(nBlks * 4) as ptr<i32>;
  ctx.blkFusedInst = alloc(nBlks * 4) as ptr<i32>;
  for (let i: i32 = 0; i < nBlks; i++) {
    ctx.blkOffsets[i] = 0;
    ctx.blkFusedInst[i] = -1;
  }
  let nInsts: i32 = f.instCount if f.instCount > 0 else 1;
  ctx.instFused = alloc(nInsts * 4) as ptr<i32>;
  for (let i: i32 = 0; i < nInsts; i++) ctx.instFused[i] = 0;

  ctx.jmpPatchCap = 128;
  ctx.jmpPatchCount = 0;
  ctx.jmpPatches = alloc(ctx.jmpPatchCap * 4) as ptr<i32>;
  ctx.jmpTargets = alloc(ctx.jmpPatchCap * 4) as ptr<i32>;
  ctx.pcCap = 32;
  ctx.pcDst = alloc(ctx.pcCap * 4) as ptr<i32>;
  ctx.pcSrc = alloc(ctx.pcCap * 4) as ptr<i32>;
  ctx.pcIsVec = alloc(ctx.pcCap * 4) as ptr<i32>;

  let addrScratch: usize = alloc(sizeof(MemAddr));
  let addr: MemAddr = addrScratch as MemAddr;

  let orderCount: i32 = f.rpoCount if f.rpoCount > 0 else f.blockCount;
  if (orderCount <= 0) {
    emitPrologue(ctx);
    emitEpilogue(ctx);
    return;
  }

  analyzeBlockFusions(ctx, orderCount);

  let shrinkWrapped: bool = false;
  if (ctx.preserveAll == 0 && (ctx.hasFrame != 0 || ctx.pushedGprCount > 0) && orderCount >= 3) {
    let b0Id: i32 = f.rpoPtr[0] if f.rpoCount > 0 else 0;
    let b0: SsaBlock = ssaBlockPtr(f, b0Id) as SsaBlock;
    let maxReg: i32 = abiMaxRegArgs(st.abi);
    let swCmpId: i32 = findShrinkWrapCmp(ctx, b0, maxReg);
    if (swCmpId >= 0) {
      let fastRetBlk: i32 = -1;
      let slowBlk: i32 = -1;
      let slowArgCount: i32 = -1;
      let fastOnTrue: bool = false;
      if (isShrinkWrapFastRetBlock(ctx, b0.succ0, b0.jmpArg0Count, maxReg)) {
        fastRetBlk = b0.succ0;
        slowBlk = b0.succ1;
        slowArgCount = b0.jmpArg1Count;
        fastOnTrue = true;
      } else if (isShrinkWrapFastRetBlock(ctx, b0.succ1, b0.jmpArg1Count, maxReg)) {
        fastRetBlk = b0.succ1;
        slowBlk = b0.succ0;
        slowArgCount = b0.jmpArg0Count;
        fastOnTrue = false;
      }
      if (fastRetBlk >= 0 && slowBlk != fastRetBlk && slowBlk != b0.id && slowArgCount == 0) {
        shrinkWrapped = true;
        emitShrinkWrappedFn(ctx, b0, swCmpId, fastRetBlk, slowBlk, fastOnTrue, orderCount, addr);
      }
    }
  }

  if (!shrinkWrapped) {
    emitPrologue(ctx);

    for (let ri: i32 = 0; ri < orderCount; ri++) {
      let bId: i32 = f.rpoPtr[ri] if f.rpoCount > 0 else ri;
      let nextBlkId: i32 = (f.rpoPtr[ri + 1] if f.rpoCount > 0 else (ri + 1)) if (ri + 1 < orderCount) else -1;
      ctx.blkOffsets[bId] = xLen(b);

      let blk: SsaBlock = ssaBlockPtr(f, bId) as SsaBlock;
      let curInst: i32 = blk.firstInst;
      if (ri == 0 && curInst >= 0) {
        let first: SsaInst = ssaInstPtr(f, curInst) as SsaInst;
        if (first.op == OP_PARAM) {
          curInst = emitEntryParams(ctx, curInst);
        }
      }

      while (curInst >= 0) {
        let inst: SsaInst = ssaInstPtr(f, curInst) as SsaInst;
        if (ctx.instFused[curInst] == 0) {
          emitSsaInst(ctx, inst, addr);
        }
        curInst = inst.nextInst;
      }

      emitTerminator(ctx, blk, nextBlkId);
    }
  }

  // Patch all intra-function block jump offsets
  for (let pi: i32 = 0; pi < ctx.jmpPatchCount; pi++) {
    let pOff: i32 = ctx.jmpPatches[pi];
    let targetBlk: i32 = ctx.jmpTargets[pi];
    let targetOff: i32 = ctx.blkOffsets[targetBlk] if (targetBlk >= 0 && targetBlk < f.blockCount) else 0;
    xPatch32(b, pOff, targetOff - (pOff + 4));
  }
}

@unsafe
export function emitSsaFnX64(st: XState, ssaFnPtr: usize, raPtr: usize): void {
  emitSsaFnX64Ex(st, ssaFnPtr, raPtr, 0);
}

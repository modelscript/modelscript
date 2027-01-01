// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct Canonical SoA Structured SSA MIR -> Idiomatic Native C23 emitter.
// Zero generics; Stage-0 compatible. Dual-mode hosted POSIX/WASI & -DMS_FREESTANDING.
// Features:
//   - Zero-memory scalar STACK_SLOT promotion to native C23 stack locals
//   - Native C23 locals for SSA values & block params (zero-initialized)
//   - Flat labels + goto + native switch + parallel-copy temps for cyclic edges
//   - Full C23 UB guards (unsigned wrapping ops, INT_MIN/-1 div guard, shift masking)
//   - Exact IEEE-754 bit constants via ms_f32_from_bits / ms_f64_from_bits
//   - Branchless ms_select_ct_* & volatile-barriered ms_mem_zeroize / MMIO
//   - MS_STATIC_MEM_PAGES & #line debug emission honoring --static-mem-pages / --debug
//   - #ifdef MS_TEST_MAIN runner matching emit/c23.ms
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { writeFile } from "@modelscript/std/sys/bootstrap/fs";
import { FileKind, makeDirectory, pathKind } from "@modelscript/std/sys/pal/wasi-fs";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { MirFunc, MirModule } from "../ir/mir";
import { bitsToF64 } from "../ir/mir-builder";
import {
  BUILTIN_ATOMIC_ADD,
  BUILTIN_ATOMIC_AND,
  BUILTIN_ATOMIC_MAX,
  BUILTIN_ATOMIC_MIN,
  BUILTIN_ATOMIC_NOTIFY,
  BUILTIN_ATOMIC_OR,
  BUILTIN_ATOMIC_SUB,
  BUILTIN_ATOMIC_WAIT,
  BUILTIN_ATOMIC_WAIT64,
  BUILTIN_ATOMIC_XCHG,
  BUILTIN_ATOMIC_XOR,
  BUILTIN_CALL_INDIRECT1,
  BUILTIN_CALL_INDIRECT_RANGE,
  BUILTIN_CLI,
  BUILTIN_CLZ32,
  BUILTIN_CLZ64,
  BUILTIN_CTZ32,
  BUILTIN_CTZ64,
  BUILTIN_F32_ABS,
  BUILTIN_F32_CEIL,
  BUILTIN_F32_COPYSIGN,
  BUILTIN_F32_FLOOR,
  BUILTIN_F32_MAX,
  BUILTIN_F32_MIN,
  BUILTIN_F32_NEAREST,
  BUILTIN_F32_SQRT,
  BUILTIN_F32_TRUNC,
  BUILTIN_F32X4_ABS,
  BUILTIN_F32X4_ADD,
  BUILTIN_F32X4_CEIL,
  BUILTIN_F32X4_DIV,
  BUILTIN_F32X4_EXTRACT,
  BUILTIN_F32X4_FLOOR,
  BUILTIN_F32X4_MAX,
  BUILTIN_F32X4_MIN,
  BUILTIN_F32X4_MUL,
  BUILTIN_F32X4_NEAREST,
  BUILTIN_F32X4_NEG,
  BUILTIN_F32X4_SPLAT,
  BUILTIN_F32X4_SQRT,
  BUILTIN_F32X4_SUB,
  BUILTIN_F32X4_TRUNC,
  BUILTIN_F64_ABS,
  BUILTIN_F64_CEIL,
  BUILTIN_F64_COPYSIGN,
  BUILTIN_F64_FLOOR,
  BUILTIN_F64_MAX,
  BUILTIN_F64_MIN,
  BUILTIN_F64_NEAREST,
  BUILTIN_F64_SQRT,
  BUILTIN_F64_TRUNC,
  BUILTIN_F64X2_ABS,
  BUILTIN_F64X2_ADD,
  BUILTIN_F64X2_CEIL,
  BUILTIN_F64X2_DIV,
  BUILTIN_F64X2_EXTRACT,
  BUILTIN_F64X2_FLOOR,
  BUILTIN_F64X2_MAX,
  BUILTIN_F64X2_MIN,
  BUILTIN_F64X2_MUL,
  BUILTIN_F64X2_NEAREST,
  BUILTIN_F64X2_NEG,
  BUILTIN_F64X2_SPLAT,
  BUILTIN_F64X2_SQRT,
  BUILTIN_F64X2_SUB,
  BUILTIN_F64X2_TRUNC,
  BUILTIN_HLT,
  BUILTIN_I32X4_ABS,
  BUILTIN_I32X4_ADD,
  BUILTIN_I32X4_AND,
  BUILTIN_I32X4_EXTRACT,
  BUILTIN_I32X4_MAX_S,
  BUILTIN_I32X4_MIN_S,
  BUILTIN_I32X4_MUL,
  BUILTIN_I32X4_NEG,
  BUILTIN_I32X4_OR,
  BUILTIN_I32X4_SPLAT,
  BUILTIN_I32X4_SUB,
  BUILTIN_I32X4_XOR,
  BUILTIN_INB,
  BUILTIN_INL,
  BUILTIN_INVLPG,
  BUILTIN_INW,
  BUILTIN_IO_BARRIER,
  BUILTIN_INLINE_ASM,
  BUILTIN_LONGJMP,
  BUILTIN_MIR_SP_RESTORE,
  BUILTIN_MIR_SP_SAVE,
  BUILTIN_OUTB,
  BUILTIN_LOCAL_ID_X,
  BUILTIN_LOCAL_ID_Y,
  BUILTIN_LOCAL_ID_Z,
  BUILTIN_NUM_WORKGROUPS_X,
  BUILTIN_NUM_WORKGROUPS_Y,
  BUILTIN_NUM_WORKGROUPS_Z,
  BUILTIN_OUTL,
  BUILTIN_OUTW,
  BUILTIN_POPCNT32,
  BUILTIN_POPCNT64,
  BUILTIN_RDMSR,
  BUILTIN_RDTSC,
  BUILTIN_READ_CR2,
  BUILTIN_READ_CR3,
  BUILTIN_ROTL32,
  BUILTIN_ROTL64,
  BUILTIN_SETJMP,
  BUILTIN_ROTR32,
  BUILTIN_ROTR64,
  BUILTIN_SIMD_LOAD128,
  BUILTIN_SIMD_STORE128,
  BUILTIN_STACK_ALLOC,
  BUILTIN_STATIC_ASSERT,
  BUILTIN_STI,
  BUILTIN_SUBGROUP_BALLOT,
  BUILTIN_SUBGROUP_ID,
  BUILTIN_SUBGROUP_INVOCATION_ID,
  BUILTIN_SUBGROUP_SIZE,
  BUILTIN_CT_DECLASSIFY_I32,
  BUILTIN_SYSCALL,
  BUILTIN_TARGET_MODE,
  BUILTIN_THREAD_ID,
  BUILTIN_THREAD_ID_X,
  BUILTIN_THREAD_ID_Y,
  BUILTIN_THREAD_ID_Z,
  BUILTIN_THREAD_JOIN,
  BUILTIN_THREAD_SPAWN,
  BUILTIN_THREAD_YIELD,
  BUILTIN_TRAP,
  BUILTIN_V128_AND,
  BUILTIN_V128_NOT,
  BUILTIN_V128_OR,
  BUILTIN_V128_XOR,
  BUILTIN_WORKGROUP_ID_X,
  BUILTIN_WORKGROUP_ID_Y,
  BUILTIN_WORKGROUP_ID_Z,
  BUILTIN_WORKGROUP_LOAD_F32,
  BUILTIN_WORKGROUP_STORE_F32,
  BUILTIN_WRITE_CR3,
} from "../ir/types";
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
  LINK_EXPORT,
  LINK_IMPORT,
  LINK_WEAK,
  CC_SYSV,
  CC_WIN64,
  CC_STDCALL,
  FN_FLAG_HIDDEN,
  FN_FLAG_NAKED,
  FN_FLAG_NORETURN,
  FN_FLAG_USED,
  FN_FLAG_VARIADIC,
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
  MIR_OP_BARRIER,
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
  MIR_OP_FREM,
  MIR_OP_FSUB,
  MIR_OP_GC_GET,
  MIR_OP_GC_NEW,
  MIR_OP_GC_SET,
  MIR_OP_GLOBAL_LOAD,
  MIR_OP_GLOBAL_STORE,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LNOT,
  MIR_OP_LOAD,
  MIR_OP_LSHR,
  MIR_OP_MEM_COPY,
  MIR_OP_MEM_FILL,
  MIR_OP_MEM_GROW,
  MIR_OP_MEM_ZEROIZE,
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
  MIR_OP_STORE,
  MIR_OP_STR_ADDR,
  MIR_OP_SUB,
  MIR_OP_SUBGROUP_OP,
  MIR_OP_UDIV,
  MIR_OP_UREM,
  MIR_OP_VEC_OP,
  MIR_OP_XOR,
  MIR_TY_BOOL,
  MIR_TY_BV,
  MIR_TY_F32,
  MIR_TY_F64,
  MIR_TY_GCREF,
  MIR_TY_INT,
  MIR_TY_PTR,
  MIR_TY_VEC,
  MIR_TY_VOID,
  AS_THREAD_LOCAL,
  SG_BALLOT,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
  TERM_SWITCH,
  TERM_UNREACHABLE,
  TY_MIR_F32X4,
  TY_MIR_F32X8,
  TY_MIR_F64X2,
  TY_MIR_F64X4,
  TY_MIR_I16X8,
  TY_MIR_I32,
  TY_MIR_I32X4,
  TY_MIR_I32X8,
  TY_MIR_I64X2,
  TY_MIR_I64X4,
  TY_MIR_I8X16,
  TY_MIR_U32X4,
  TY_MIR_VOID,
  VEC_ADD,
  VEC_AND,
  VEC_CMP_EQ,
  VEC_CMP_GE,
  VEC_CMP_GT,
  VEC_CMP_LE,
  VEC_CMP_LT,
  VEC_CMP_NE,
  VEC_DIV,
  VEC_EXTRACT,
  VEC_FMA,
  VEC_HADD,
  VEC_HMAX,
  VEC_HMIN,
  VEC_LOAD_128,
  VEC_LOAD_256,
  VEC_MASKED_LOAD,
  VEC_MASKED_STORE,
  VEC_MAX,
  VEC_MIN,
  VEC_MUL,
  VEC_OR,
  VEC_SELECT,
  VEC_SEXT,
  VEC_SPLAT,
  VEC_STORE_128,
  VEC_STORE_256,
  VEC_SUB,
  VEC_XOR,
  VEC_ZEXT,
  VF_NONZERO,
  VF_NOTRAP,
  mirVecTyIs256,
  OVF_TRAP,
  MO_RELAXED,
  MO_ACQ,
  MO_REL,
  MO_SEQ_CST,
  MO_ACQ_REL,
  instIsAtomicWeak,
  instIsVolatile,
  instMemOrder,
  instOvfMode,
} from "../ir/mir-types";
import { getStackAlignment, getStackAllocLimit } from "../passes/alloc-config";
import { getC23EmitDebugLines, getC23StaticMemPages } from "./c23-header";
import { GcTypeTable, buildGcTypeTable, isGcRuntimeHelperName, isNativeGcMode } from "../passes/mir-opt/gc-lower";
import { emitC23ExternBridge, emitC23GcRuntime, emitC23RuntimePreamble, emitC23ThreadPool } from "./c23-runtime";
import { isFlat64 } from "./config";
import { getSanitizeOverflow } from "./config";

function isValidFreestandingExportNameMir(ptr: usize, len: i32): bool {
  if (ptr == 0 || len <= 0) return false;
  unsafe { let src = ptr as u8*;
  if (len >= 2 && (src[0] as i32) == 95 && (src[1] as i32) == 95) return false;
  let c0 = src[0] as i32;
  let ok0 = (c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122) || c0 == 95;
  if (!ok0) return false;
  let i = 1;
  while (i < len) {
    let c = src[i] as i32;
    let ok = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c == 95;
    if (!ok) return false;
    i += 1;
  } }
  return true;
}

function mirMemOrderCStr(mo: i32): u8* {
  switch (mo) {
    case MO_RELAXED: return "__ATOMIC_RELAXED" as u8*;
    case MO_ACQ: return "__ATOMIC_ACQUIRE" as u8*;
    case MO_REL: return "__ATOMIC_RELEASE" as u8*;
    case MO_ACQ_REL: return "__ATOMIC_ACQ_REL" as u8*;
    default: return "__ATOMIC_SEQ_CST" as u8*;
  }
}

function mirClampFailOrder(mo: i32): i32 {
  if (mo == MO_REL) return MO_RELAXED;
  if (mo == MO_ACQ_REL) return MO_ACQ;
  return mo;
}

function mirAtomicElemTy(mod: MirModule, fn: MirFunc, ptrVal: i32, fallbackTy: i32): i32 {
  let _m = mod;
  let _f = fn;
  let _p = ptrVal;
  return fallbackTy;
}

function mirCTypeStr(mod: MirModule, ty: i32): u8* {
  if (ty <= 0 || ty >= mod.tyCount) return "void" as u8*;
  unsafe { let k = mod.tyKind[ty];
  if (k == MIR_TY_VOID) return "void" as u8*;
  if (k == MIR_TY_BOOL) return "bool" as u8*;
  if (k == MIR_TY_F32) return "float" as u8*;
  if (k == MIR_TY_F64) return "double" as u8*;
  if (k == MIR_TY_VEC) {
    if (ty == TY_MIR_F32X4) return "ms_f32x4" as u8*;
    if (ty == TY_MIR_F64X2) return "ms_f64x2" as u8*;
    if (ty == TY_MIR_I32X4) return "ms_i32x4" as u8*;
    if (ty == TY_MIR_U32X4) return "ms_u32x4" as u8*;
    if (ty == TY_MIR_I8X16) return "ms_i8x16" as u8*;
    if (ty == TY_MIR_I16X8) return "ms_i16x8" as u8*;
    if (ty == TY_MIR_I64X2) return "ms_i64x2" as u8*;
    if (ty == TY_MIR_F32X8) return "ms_f32x8" as u8*;
    if (ty == TY_MIR_F64X4) return "ms_f64x4" as u8*;
    if (ty == TY_MIR_I32X8) return "ms_i32x8" as u8*;
    if (ty == TY_MIR_I64X4) return "ms_i64x4" as u8*;
    return "ms_v128" as u8*;
  }
  if (k == MIR_TY_INT) {
    let bits = mod.tyBits[ty];
    let sgn = mod.tyLenOrRank[ty] != 0;
    if (bits == 8) return ("int8_t" as u8*) if sgn else ("uint8_t" as u8*);
    if (bits == 16) return ("int16_t" as u8*) if sgn else ("uint16_t" as u8*);
    if (bits == 64) return ("int64_t" as u8*) if sgn else ("uint64_t" as u8*);
    return ("int32_t" as u8*) if sgn else ("uint32_t" as u8*);
  }
  if (k == MIR_TY_BV) return ("uint64_t" as u8*) if mod.tyBits[ty] > 32 else ("uint32_t" as u8*);
  if (k == MIR_TY_GCREF && isNativeGcMode()) return "uintptr_t" as u8*;
  if (k == MIR_TY_PTR) return ("uintptr_t" as u8*) if isFlat64() else ("uint32_t" as u8*); }
  return "int32_t" as u8*;
}

function mirLoadStoreSuffix(mod: MirModule, ty: i32): u8* {
  if (ty <= 0 || ty >= mod.tyCount) return "i32" as u8*;
  unsafe { let k = mod.tyKind[ty];
  if (k == MIR_TY_BOOL) return "bool" as u8*;
  if (k == MIR_TY_F32) return "f32" as u8*;
  if (k == MIR_TY_F64) return "f64" as u8*;
  if (k == MIR_TY_INT) {
    let bits = mod.tyBits[ty];
    let sgn = mod.tyLenOrRank[ty] != 0;
    if (bits == 8) return ("i8" as u8*) if sgn else ("u8" as u8*);
    if (bits == 16) return ("i16" as u8*) if sgn else ("u16" as u8*);
    if (bits == 64) return ("i64" as u8*) if sgn else ("u64" as u8*);
    return ("i32" as u8*) if sgn else ("u32" as u8*);
  }
  if (k == MIR_TY_BV) return ("u64" as u8*) if mod.tyBits[ty] > 32 else ("u32" as u8*);
  if (k == MIR_TY_GCREF && isNativeGcMode()) return "u64" as u8*;
  if (k == MIR_TY_PTR) return ("u64" as u8*) if isFlat64() else ("u32" as u8*); }
  return "i32" as u8*;
}

function mirCZeroExpr(mod: MirModule, ty: i32): u8* {
  if (ty <= 0 || ty >= mod.tyCount) return "0" as u8*;
  unsafe { let k = mod.tyKind[ty];
  if (k == MIR_TY_BOOL) return "false" as u8*;
  if (k == MIR_TY_F32) return "0.0f" as u8*;
  if (k == MIR_TY_F64) return "0.0" as u8*;
  if (k == MIR_TY_VEC) return "{0}" as u8*;
  if (k == MIR_TY_INT) {
    let bits = mod.tyBits[ty];
    let sgn = mod.tyLenOrRank[ty] != 0;
    if (bits == 64) return ("0LL" as u8*) if sgn else ("0ULL" as u8*);
    return ("0" as u8*) if sgn else ("0u" as u8*);
  }
  if (k == MIR_TY_BV) return ("0ULL" as u8*) if mod.tyBits[ty] > 32 else ("0u" as u8*);
  if (k == MIR_TY_GCREF && isNativeGcMode()) return "0u" as u8*;
  if (k == MIR_TY_PTR) return ("0ULL" as u8*) if isFlat64() else ("0u" as u8*); }
  return "0" as u8*;
}

function mirIsI64C(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe { let k = mod.tyKind[ty];
  return (k == MIR_TY_INT && mod.tyBits[ty] == 64) || (k == MIR_TY_BV && mod.tyBits[ty] > 32) || (k == MIR_TY_PTR && isFlat64()); }
}

function mirIsF32C(mod: MirModule, ty: i32): bool {
  unsafe { return ty >= 0 && ty < mod.tyCount && mod.tyKind[ty] == MIR_TY_F32; }
}

function mirIsF64C(mod: MirModule, ty: i32): bool {
  unsafe { return ty >= 0 && ty < mod.tyCount && mod.tyKind[ty] == MIR_TY_F64; }
}

function mirIsVecC(mod: MirModule, ty: i32): bool {
  unsafe { return ty >= 0 && ty < mod.tyCount && mod.tyKind[ty] == MIR_TY_VEC; }
}

function mirIsSignedC(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return true;
  unsafe { if (mod.tyKind[ty] == MIR_TY_INT) return mod.tyLenOrRank[ty] != 0; }
  return false;
}

function mirByteSizeC(mod: MirModule, ty: i32): i32 {
  if (ty <= 0 || ty >= mod.tyCount) return 4;
  unsafe { let k = mod.tyKind[ty];
  if (k == MIR_TY_BOOL) return 1;
  if (k == MIR_TY_INT) return (mod.tyBits[ty] + 7) >> 3;
  if (k == MIR_TY_BV) return 8 if mod.tyBits[ty] > 32 else 4;
  if (k == MIR_TY_F32) return 4;
  if (k == MIR_TY_F64) return 8;
  if (k == MIR_TY_GCREF && isNativeGcMode()) return 8;
  if (k == MIR_TY_PTR) return 8 if isFlat64() else 4;
  if (k == MIR_TY_VEC) return 32 if (mirVecTyIs256(ty) || mod.tyBits[ty] == 256) else 16; }
  return 4;
}

function mirCmpOpStr(cc: i32): u8* {
  switch (cc) {
    case MIR_CC_EQ: return "==" as u8*;
    case MIR_CC_NE: return "!=" as u8*;
    case MIR_CC_SLT:
    case MIR_CC_ULT: return "<" as u8*;
    case MIR_CC_SLE:
    case MIR_CC_ULE: return "<=" as u8*;
    case MIR_CC_SGT:
    case MIR_CC_UGT: return ">" as u8*;
    case MIR_CC_SGE:
    case MIR_CC_UGE: return ">=" as u8*;
    default: return "==" as u8*;
  }
}

function mirCmpIsUnsigned(cc: i32): bool {
  return cc == MIR_CC_ULT || cc == MIR_CC_ULE || cc == MIR_CC_UGT || cc == MIR_CC_UGE;
}

function c23BytesStartsWith(hPtr: usize, hLen: i32, pPtr: usize, pLen: i32): bool {
  if (hLen < pLen) return false;
  unsafe { let hb = hPtr as u8*;
  let pb = pPtr as u8*;
  for (let i = 0; i < pLen; i += 1) {
    if (hb[i] != pb[i]) return false;
  } }
  return true;
}

function c23BytesContains(hPtr: usize, hLen: i32, nPtr: usize, nLen: i32): bool {
  if (nLen <= 0) return true;
  if (hLen < nLen) return false;
  unsafe { let hb = hPtr as u8*;
  let nb = nPtr as u8*;
  let lim = hLen - nLen;
  for (let i = 0; i <= lim; i += 1) {
    let ok = true;
    for (let j = 0; j < nLen; j += 1) {
      if (hb[i + j] != nb[j]) { ok = false; break; }
    }
    if (ok) return true;
  } }
  return false;
}

function mirCAbiClass(mod: MirModule, ty: i32): i32 {
  if (ty <= 0 || ty >= mod.tyCount) return 0;
  unsafe { let k = mod.tyKind[ty];
  if (k == MIR_TY_VOID) return 0;
  if (k == MIR_TY_BOOL || k == MIR_TY_PTR) return 1;
  if (k == MIR_TY_INT) return 2 if mod.tyBits[ty] > 32 else 1;
  if (k == MIR_TY_F32) return 3;
  if (k == MIR_TY_F64) return 4;
  if (k == MIR_TY_VEC) return 5; }
  return 1;
}

class C23MirWriter {
  out: ByteBuffer;
  mod: MirModule;
  emitDebugLines: bool;
  lastLine: i32;
  fnHasRetSlot: u8*;
  splitMode: bool;
  sharedMode: bool;
  gcTypeTbl: GcTypeTable?;

  constructor(out: ByteBuffer, mod: MirModule) {
    this.out = out;
    this.mod = mod;
    this.emitDebugLines = getC23EmitDebugLines();
    this.lastLine = -1;
    this.splitMode = false;
    this.sharedMode = false;
    this.gcTypeTbl = null;
    let fc = mod.fnCount;
    unsafe { let hrs = alloc((fc + 1) as usize) as u8*;
    for (let i = 0; i <= fc; i += 1) hrs[i] = 0 as u8;
    for (let i = 0; i < fc; i += 1) {
      let f = mod.getFunc(i);
      if (f.linkage == LINK_IMPORT) continue;
      if (f.paramCount >= 1 && c23BytesContains(f.namePtr, f.nameLen, "__vdisp_" as usize, 8)) {
        if (f.retTy != TY_MIR_VOID && mod.tyKind[f.retTy] != MIR_TY_VOID) {
          hrs[i] = 1 as u8;
        }
        continue;
      }
      for (let bi = 0; bi < f.blkCount; bi += 1) {
        let ii = f.blkFirstInst[bi];
        let found = false;
        while (ii >= 0) {
          if ((f.instOp[ii] as i32) == MIR_OP_STACK_SLOT && f.instImm64[ii] == (3 as i64)) {
            hrs[i] = 1 as u8;
            found = true;
            break;
          }
          ii = f.instNext[ii];
        }
        if (found) break;
      }
    }
    this.fnHasRetSlot = hrs; }
  }

  w(s: u8*): void { this.out.writeString(s); }
  wb(c: i32): void { this.out.writeByte(c as u8); }
  wi(v: i32): void { this.out.writeDecimalI32(v); }
  wu32(v: u32): void {
    unsafe { let tmp = alloc(16) as u8*;
    if (v == (0 as u32)) { this.wb(48); return; }
    let n = 0;
    let x = v;
    while (x > (0 as u32)) {
      tmp[n] = (48 + ((x % (10 as u32)) as i32)) as u8;
      x = x / (10 as u32);
      n += 1;
    }
    let i = n - 1;
    while (i >= 0) { this.wb(tmp[i] as i32); i -= 1; } }
  }
  wi64(v: i64): void {
    if (v == ((-9223372036854775807 as i64) - (1 as i64))) {
      this.w("INT64_MIN" as u8*);
      return;
    }
    if (v < (0 as i64)) {
      this.wb(45);
      this.wu64((0 as u64) - (v as u64));
      return;
    }
    this.wu64(v as u64);
  }
  wu64(v: u64): void {
    if (v == (0 as u64)) { this.wb(48); return; }
    unsafe { let tmp = alloc(24) as u8*;
    let n = 0;
    let x = v;
    while (x > (0 as u64)) {
      tmp[n] = (48 + ((x % (10 as u64)) as i32)) as u8;
      x = x / (10 as u64);
      n += 1;
    }
    let i = n - 1;
    while (i >= 0) { this.wb(tmp[i] as i32); i -= 1; } }
  }
  wHexU32(v: u32): void {
    this.w("0x" as u8*);
    let hex = "0123456789abcdef" as u8*;
    let sh = 28;
    while (sh >= 0) {
      let nib = ((v >> (sh as u32)) & (15 as u32)) as i32;
      unsafe { this.wb(hex[nib] as i32); }
      sh -= 4;
    }
    this.wb(117); // u
  }
  wHexU64(v: u64): void {
    this.w("0x" as u8*);
    let hex = "0123456789abcdef" as u8*;
    let sh = 60;
    while (sh >= 0) {
      let nib = ((v >> (sh as u64)) & (15 as u64)) as i32;
      unsafe { this.wb(hex[nib] as i32); }
      sh -= 4;
    }
    this.w("ULL" as u8*);
  }
  wVal(v: i32): void { this.w("__v_" as u8*); this.wi(v); }
  wSlot(v: i32): void { this.w("__s_" as u8*); this.wi(v); }
  wFn(idx: i32): void { this.w("__ms_fn_" as u8*); this.wi(idx); }
  wGlob(idx: i32): void { this.w("__ms_g_" as u8*); this.wi(idx); }
  wIntLit(ty: i32, bits: i64): void {
    if (mirIsI64C(this.mod, ty)) {
      if (mirIsSignedC(this.mod, ty)) {
        if (bits == ((-9223372036854775807 as i64) - (1 as i64))) {
          this.w("INT64_MIN" as u8*);
        } else {
          this.wb(40); this.wi64(bits); this.w("LL)" as u8*);
        }
      } else {
        this.wb(40); this.wu64(bits as u64); this.w("ULL)" as u8*);
      }
      return;
    }
    let iv = bits as i32;
    if (iv == (-2147483647 - 1)) {
      this.w("((int32_t)INT32_MIN)" as u8*);
      return;
    }
    this.w("((" as u8*);
    this.w(mirCTypeStr(this.mod, ty));
    this.w(")(" as u8*);
    this.wi(iv);
    this.w("))" as u8*);
  }
  wFloatLit(ty: i32, bits: i64): void {
    if (mirIsF32C(this.mod, ty)) {
      let tmp = alloc(4);
      unsafe { (tmp as f32*)[0] = bitsToF64(bits) as f32;
      let u = (tmp as u32*)[0];
      this.w("ms_f32_from_bits(" as u8*);
      this.wHexU32(u); }
      this.wb(41);
      return;
    }
    this.w("ms_f64_from_bits(" as u8*);
    this.wHexU64(bits as u64);
    this.wb(41);
  }
  wEscapedCBytes(ptr: usize, len: i32): void {
    unsafe { let p = ptr as u8*;
    this.wb(34);
    for (let i = 0; i < len; i += 1) {
      let c = p[i] as i32;
      if (c >= 32 && c <= 126 && c != 34 && c != 92 && c != 63) {
        this.wb(c);
      } else {
        this.wb(92);
        this.wb(48 + ((c >> 6) & 7));
        this.wb(48 + ((c >> 3) & 7));
        this.wb(48 + (c & 7));
      }
    } }
    this.wb(34);
  }
  wSanitizedBytes(ptr: usize, len: i32): void {
    unsafe { let p = ptr as u8*;
    for (let i = 0; i < len; i += 1) {
      let c = p[i] as i32;
      if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c == 95) {
        this.wb(c);
      } else {
        this.wb(95);
      }
    } }
  }
  wVecArg(v: i32, wantTy: i32): void {
    this.w("MS_VBITCAST(" as u8*);
    this.w(mirCTypeStr(this.mod, wantTy));
    this.w(", " as u8*);
    this.wVal(v);
    this.wb(41);
  }
  wCastedLoad(ty: i32, ptrExpr: i32, isVol: bool): void {
    if (mirIsVecC(this.mod, ty)) {
      this.w("ms_load_v128_as_" as u8*);
      if (ty == TY_MIR_F32X4) this.w("f32x4(" as u8*);
      else if (ty == TY_MIR_F64X2) this.w("f64x2(" as u8*);
      else if (ty == TY_MIR_I32X4) this.w("i32x4(" as u8*);
      else if (ty == TY_MIR_I64X2) this.w("i64x2(" as u8*);
      else this.w("v128(" as u8*);
      this.wVal(ptrExpr);
      this.wb(41);
      return;
    }
    if (isVol) {
      this.w("ms_load_vol_" as u8*);
      this.w(mirLoadStoreSuffix(this.mod, ty));
      this.w("((ms_ptr_t)" as u8*);
      this.wVal(ptrExpr);
      this.wb(41);
      return;
    }
    this.w("((" as u8*);
    this.w(mirCTypeStr(this.mod, ty));
    this.w(")ms_load_" as u8*);
    this.w(mirLoadStoreSuffix(this.mod, ty));
    this.w("((ms_ptr_t)" as u8*);
    this.wVal(ptrExpr);
    this.w("))" as u8*);
  }
  wCastedStore(ty: i32, ptrExpr: i32, valExpr: i32, isVol: bool): void {
    if (mirIsVecC(this.mod, ty)) {
      this.w("  ms_store_v128_raw((ms_ptr_t)" as u8*);
      this.wVal(ptrExpr);
      this.w(", (const void *)&" as u8*);
      this.wVal(valExpr);
      this.w(");\n" as u8*);
      return;
    }
    if (isVol) {
      this.w("  ms_store_vol_" as u8*);
      this.w(mirLoadStoreSuffix(this.mod, ty));
      this.w("((ms_ptr_t)" as u8*);
      this.wVal(ptrExpr);
      this.w(", (" as u8*);
      this.w(mirCTypeStr(this.mod, ty));
      this.w(")" as u8*);
      this.wVal(valExpr);
      this.w(");\n" as u8*);
      return;
    }
    this.w("  ms_store_" as u8*);
    this.w(mirLoadStoreSuffix(this.mod, ty));
    this.w("((ms_ptr_t)" as u8*);
    this.wVal(ptrExpr);
    this.w(", (" as u8*);
    this.w(mirCTypeStr(this.mod, ty));
    this.w(")" as u8*);
    this.wVal(valExpr);
    this.w(");\n" as u8*);
  }
  emitStructLayouts(): void {
    let mod = this.mod;
    if (mod.structCount <= 0) return;
    this.w("/* MIR struct layouts */\n" as u8*);
    for (let si = 0; si < mod.structCount; si += 1) {
      unsafe { let sz = mod.structSize[si];
      let al = mod.structAlign[si];
      let fs = mod.structFieldStart[si];
      let fc = mod.structFieldCount[si];
      this.w("typedef struct ms_mir_layout_" as u8*);
      this.wi(si);
      this.wb(95);
      this.wSanitizedBytes(mod.structNamePtr[si], mod.structNameLen[si]);
      this.w(" { /* size=" as u8*);
      this.wi(sz);
      this.w(" align=" as u8*);
      this.wi(al);
      this.w(" */\n" as u8*);
      for (let j = 0; j < fc; j += 1) {
        let fi = fs + j;
        this.w("  /* field " as u8*);
        this.wSanitizedBytes(mod.fieldNamePtr[fi], mod.fieldNameLen[fi]);
        this.w(" off=" as u8*);
        this.wi(mod.fieldOffset[fi]);
        this.w(" size=" as u8*);
        this.wi(mod.fieldSize[fi]);
        this.w(" */\n" as u8*);
      }
      this.w("  uint8_t _bytes[" as u8*);
      this.wi(sz if sz > 0 else 1); }
      this.w("];\n} ms_mir_layout_" as u8*);
      this.wi(si);
      this.wb(95);
      unsafe { this.wSanitizedBytes(mod.structNamePtr[si], mod.structNameLen[si]); }
      this.w(";\n" as u8*);
    }
    this.wb(10);
  }
  getGcDescIdx(structId: i32): i32 {
    if (this.gcTypeTbl == null) {
      this.gcTypeTbl = buildGcTypeTable(this.mod);
    }
    let tbl = this.gcTypeTbl;
    if (tbl == null) return 0;
    return tbl.findDescIdx(structId);
  }
  emitGcTypeTable(): void {
    if (!isNativeGcMode()) return;
    let tbl = buildGcTypeTable(this.mod);
    this.gcTypeTbl = tbl;
    this.w("static const MsGcTypeDesc __ms_gc_type_table[" as u8*);
    let emitCount = tbl.count if tbl.count > 0 else 1;
    this.wi(emitCount);
    this.w("] = {\n" as u8*);
    if (tbl.count <= 0) {
      this.w("  { 0u, 0u, 0ULL }\n" as u8*);
    } else {
      for (let i = 0; i < tbl.count; i += 1) {
        unsafe {
          this.w("  { " as u8*);
          this.wi(tbl.sizeBytes[i]);
          this.w("u, " as u8*);
          this.wi(tbl.isRefArray[i] as i32);
          this.w("u, 0x" as u8*);
          let bm = tbl.ptrBitmap[i];
          let hexDig = "0123456789abcdef" as u8*;
          for (let hi = 0; hi < 16; hi += 1) {
            let sh = ((15 - hi) * 4) as u64;
            let nib = ((bm >> sh) & (0xf as u64)) as i32;
            this.wb(hexDig[nib] as i32);
          }
          this.w("ULL }" as u8*);
          if (i + 1 < tbl.count) this.w("," as u8*);
          this.w("\n" as u8*);
        }
      }
    }
    this.w("};\n" as u8*);
    this.w("#define MS_GC_TYPE_COUNT " as u8*);
    this.wi(tbl.count);
    this.w("u\n\n" as u8*);
  }

  emitPreamble(stackBase: i32, stackLimit: i32, bumpStart: i32, minPages: i32): void {
    let staticPages = getC23StaticMemPages();
    if (staticPages < minPages) staticPages = minPages;
    emitC23RuntimePreamble(
      this.out,
      this.mod.dataLen,
      stackBase,
      stackLimit,
      bumpStart,
      minPages,
      staticPages,
      getStackAlignment(),
      getStackAllocLimit(),
      getSanitizeOverflow() != 0
    );
    if (isNativeGcMode()) {
      emitC23GcRuntime(this.out);
    }
  }

  private emitGlobalDecls(): void {
    let mod = this.mod;
    let stPrefix = ("" if this.splitMode else "static ") as u8*;
    for (let i = 0; i < mod.globalCount; i += 1) {
      unsafe { let gTy = mod.globalTy[i];
      let isTls = (mod.globalAddrSpace[i] as i32) == AS_THREAD_LOCAL;
      let gLink = mod.globalLinkage[i] as i32;
      let gFlags = mod.globalFlags[i];
      let gSecLen = mod.globalSectionLen[i];
      let gLinkLen = mod.globalLinkNameLen[i];
      let hasExtAttr = gLink == LINK_WEAK || gFlags != 0 || gSecLen > 0 || gLinkLen > 0;
      if (isTls) this.w("#ifndef MS_FREESTANDING\n" as u8*);
      if (hasExtAttr) {
        this.w("#if defined(__GNUC__) || defined(__clang__)\n__attribute__((" as u8*);
        let sep = false;
        if (gLink == LINK_WEAK) { this.w("weak" as u8*); sep = true; }
        if ((gFlags & FN_FLAG_USED) != 0) { if (sep) this.w(", " as u8*); this.w("used" as u8*); sep = true; }
        if ((gFlags & FN_FLAG_HIDDEN) != 0) { if (sep) this.w(", " as u8*); this.w("visibility(\"hidden\")" as u8*); sep = true; }
        if (gSecLen > 0) {
          if (sep) this.w(", " as u8*);
          this.w("section(\"" as u8*);
          this.out.writeBytes(mod.globalSectionPtr[i] as u8*, gSecLen as isize);
          this.w("\")" as u8*);
        }
        this.w("))\n#endif\n" as u8*);
      }
      if (!hasExtAttr) this.w(stPrefix);
      if (isTls) this.w("_Thread_local " as u8*);
      this.w(mirCTypeStr(mod, gTy));
      this.wb(32);
      this.wGlob(i);
      if (gLinkLen > 0) {
        this.w(" __asm__(\"" as u8*);
        this.out.writeBytes(mod.globalLinkNamePtr[i] as u8*, gLinkLen as isize);
        this.w("\")" as u8*);
      }
      this.w(" = " as u8*);
      let ik = mod.globalInitKind[i] as i32;
      let ib = mod.globalInitBits[i];
      if (ik == 1) this.wIntLit(gTy, ib);
      else this.w(mirCZeroExpr(mod, gTy));
      this.w(";\n" as u8*);
      if (isTls) {
        this.w("#else\n" as u8*);
        this.w(stPrefix);
        this.w(mirCTypeStr(mod, gTy));
        this.wb(32);
        this.wGlob(i);
        this.w(" = " as u8*);
        if (ik == 1) this.wIntLit(gTy, ib);
        else this.w(mirCZeroExpr(mod, gTy));
        this.w(";\n#endif\n" as u8*);
      } }
    }
    this.w("\n" as u8*);
  }

  private emitInitRoutine(): void {
    let mod = this.mod;
    let stPrefix = ("" if this.splitMode else "static ") as u8*;
    this.w(stPrefix);
    this.w("bool __ms_inited = false;\n" as u8*);
    if (this.splitMode) {
      this.w("void __ms_init(void) {\n" as u8*);
    } else {
      this.w("#ifdef MS_FREESTANDING\nvoid __ms_init(void) {\n#else\nstatic void __ms_init(void) {\n#endif\n" as u8*);
    }
    this.w("  if (__ms_inited) return;\n" as u8*);
    this.w("  __ms_inited = true;\n" as u8*);
    this.w("  __ms_ensure_mem();\n" as u8*);
    this.w("  __ms_sp = MS_STACK_BASE;\n" as u8*);
    this.w("#ifndef MS_FREESTANDING\n  __ms_sp_limit = MS_STACK_LIMIT;\n  __ms_tid = 0;\n#endif\n" as u8*);
    this.w("  __ms_bump = 0u;\n  __ms_bump_lim = 0u;\n" as u8*);
    if (isNativeGcMode()) {
      this.w("  __ms_gc_register_types(__ms_gc_type_table, MS_GC_TYPE_COUNT);\n" as u8*);
    }
    for (let si = 0; si < mod.strCount; si += 1) {
      unsafe { let off = mod.strOffset[si];
      let slen = mod.strLen[si];
      this.w("  ms_mem_copy_raw(__ms_mem + " as u8*);
      this.wi(off);
      this.w("u, " as u8*);
      this.wEscapedCBytes(mod.strPtr[si], slen);
      this.w(", " as u8*);
      this.wi(slen + 1); }
      this.w("u);\n" as u8*);
    }
    for (let i = 0; i < mod.globalCount; i += 1) {
      unsafe { let ik = mod.globalInitKind[i] as i32;
      let ib = mod.globalInitBits[i];
      let gTy = mod.globalTy[i];
      if (ik == 2) {
        this.w("  " as u8*); this.wGlob(i); this.w(" = " as u8*); this.wFloatLit(gTy, ib); this.w(";\n" as u8*);
      } else if (ik == 1) {
        this.w("  " as u8*); this.wGlob(i); this.w(" = " as u8*); this.wIntLit(gTy, ib); this.w(";\n" as u8*);
      } }
    }
    this.w("}\n\n" as u8*);
  }

  private emitResetRoutine(): void {
    let mod = this.mod;
    this.w("#ifdef MS_TEST_MAIN\n#ifndef MS_FREESTANDING\n" as u8*);
    this.w("static void __ms_reset(void) {\n" as u8*);
    this.w("  __ms_join_all_threads();\n" as u8*);
    this.w("  __ms_inited = false;\n" as u8*);
    this.w("  if (__ms_mem != NULL) {\n" as u8*);
    this.w("    uint32_t init_pages = (MS_MIN_PAGES > 32u) ? MS_MIN_PAGES : 32u;\n" as u8*);
    this.w("    if (__ms_mem_is_mmap) {\n" as u8*);
    this.w("#if defined(__linux__) && defined(MADV_DONTNEED) && (SIZE_MAX >= 4294967296ULL)\n" as u8*);
    this.w("      if (madvise(__ms_mem, (size_t)__ms_mem_pages * 65536u, MADV_DONTNEED) == 0) {\n" as u8*);
    this.w("        __ms_mem_pages = init_pages;\n" as u8*);
    this.w("      } else {\n" as u8*);
    this.w("        munmap(__ms_mem, (size_t)4294967296ULL);\n" as u8*);
    this.w("        __ms_mem_is_mmap = false; __ms_mem = NULL; __ms_mem_pages = 0u;\n" as u8*);
    this.w("      }\n" as u8*);
    this.w("#else\n" as u8*);
    this.w("      if (__ms_mem_pages != init_pages) {\n" as u8*);
    this.w("#if (defined(__unix__) || defined(__APPLE__)) && (SIZE_MAX >= 4294967296ULL)\n" as u8*);
    this.w("        munmap(__ms_mem, (size_t)4294967296ULL);\n" as u8*);
    this.w("#endif\n" as u8*);
    this.w("        __ms_mem_is_mmap = false; __ms_mem = NULL; __ms_mem_pages = 0u;\n" as u8*);
    this.w("      } else { __builtin_memset(__ms_mem, 0, (size_t)init_pages * 65536u); }\n" as u8*);
    this.w("#endif\n" as u8*);
    this.w("    } else if (__ms_mem_pages != init_pages) {\n" as u8*);
    this.w("      free(__ms_mem); __ms_mem = NULL; __ms_mem_pages = 0u;\n" as u8*);
    this.w("    } else { __builtin_memset(__ms_mem, 0, (size_t)init_pages * 65536u); }\n" as u8*);
    this.w("  }\n" as u8*);
    for (let i = 0; i < mod.globalCount; i += 1) {
      unsafe { let gTy = mod.globalTy[i];
      this.w("  " as u8*); this.wGlob(i); this.w(" = " as u8*); this.w(mirCZeroExpr(mod, gTy)); } this.w(";\n" as u8*);
    }
    this.w("  __ms_init();\n}\n#else\n" as u8*);
    this.w("static void __ms_reset(void) {\n" as u8*);
    this.w("  __ms_inited = false;\n" as u8*);
    this.w("  ms_mem_zero_raw(__ms_mem, (size_t)__ms_mem_pages * 65536u);\n" as u8*);
    for (let i = 0; i < mod.globalCount; i += 1) {
      unsafe { let gTy = mod.globalTy[i];
      this.w("  " as u8*); this.wGlob(i); this.w(" = " as u8*); this.w(mirCZeroExpr(mod, gTy)); } this.w(";\n" as u8*);
    }
    this.w("  __ms_init();\n}\n#endif\n#endif\n\n" as u8*);
  }

  emitGlobalsAndData(): void {
    this.emitGlobalDecls();
    this.emitInitRoutine();
    this.emitResetRoutine();
  }

  emitFnTableAndThreadPool(): void {
    let mod = this.mod;
    let fnTableLen = 0;
    for (let i = 0; i < mod.fnCount; i += 1) {
      let f = mod.getFunc(i);
      if (f.id + 1 > fnTableLen) fnTableLen = f.id + 1;
    }
    if (fnTableLen <= 0) fnTableLen = 1;
    unsafe { let hasFnId = alloc(((fnTableLen + 1) as usize) * 4) as i32*;
    for (let i = 0; i <= fnTableLen; i += 1) hasFnId[i] = 0;
    for (let i = 0; i < mod.fnCount; i += 1) {
      let f = mod.getFunc(i);
      if (f.linkage == LINK_IMPORT && (f.fnFlags & FN_FLAG_VARIADIC) != 0) continue;
      if (f.id >= 0 && f.id < fnTableLen) hasFnId[f.id] = 1;
    }
    if (!this.splitMode) {
      this.w("#define MS_FN_TABLE_LEN " as u8*);
      this.wi(fnTableLen);
      this.w("u\n" as u8*);
      this.w("static " as u8*);
    }
    this.w("void (*const __ms_fn_table[MS_FN_TABLE_LEN])(void) = {\n" as u8*);
    for (let fi = 0; fi < fnTableLen; fi += 1) {
      if (hasFnId[fi] != 0) {
        this.w("  (void (*)(void))" as u8*);
        this.wFn(fi);
        this.w(",\n" as u8*);
      } else {
        this.w("  (void (*)(void))0,\n" as u8*);
      }
    } }
    this.w("};\n\n" as u8*);
    if (!this.splitMode) emitC23ThreadPool(this.out);
  }

  private fnHasExternalAttr(fn: MirFunc): bool {
    return (
      fn.linkage == LINK_WEAK ||
      fn.fnFlags != 0 ||
      fn.sectionLen > 0 ||
      fn.linkNameLen > 0 ||
      fn.cc == CC_SYSV ||
      fn.cc == CC_WIN64 ||
      fn.cc == CC_STDCALL
    );
  }

  emitFuncAbiAttrs(fn: MirFunc, isDecl: bool): void {
    let wantDefaultVis = this.sharedMode && fn.linkage == LINK_EXPORT && (fn.fnFlags & FN_FLAG_HIDDEN) == 0;
    if (wantDefaultVis) {
      this.w("MS_EXPORT_SYM " as u8*);
    }
    let hasAttr = this.fnHasExternalAttr(fn);
    if (!hasAttr) return;
    let hasGnuAttr = (
      fn.linkage == LINK_WEAK ||
      fn.fnFlags != 0 ||
      fn.sectionLen > 0 ||
      fn.cc == CC_SYSV ||
      fn.cc == CC_WIN64 ||
      fn.cc == CC_STDCALL
    );
    if (hasGnuAttr) {
      this.w("#if defined(__GNUC__) || defined(__clang__)\n__attribute__((" as u8*);
      let sep = false;
      if (fn.linkage == LINK_WEAK) { this.w("weak" as u8*); sep = true; }
      if ((fn.fnFlags & FN_FLAG_USED) != 0) { if (sep) this.w(", " as u8*); this.w("used" as u8*); sep = true; }
      if ((fn.fnFlags & FN_FLAG_NAKED) != 0 && !isDecl) { if (sep) this.w(", " as u8*); this.w("naked" as u8*); sep = true; }
      if ((fn.fnFlags & FN_FLAG_NORETURN) != 0) { if (sep) this.w(", " as u8*); this.w("noreturn" as u8*); sep = true; }
      if ((fn.fnFlags & FN_FLAG_HIDDEN) != 0) { if (sep) this.w(", " as u8*); this.w("visibility(\"hidden\")" as u8*); sep = true; }
      if (fn.sectionLen > 0) {
        if (sep) this.w(", " as u8*);
        this.w("section(\"" as u8*);
        unsafe { this.out.writeBytes(fn.sectionPtr as u8*, fn.sectionLen as isize); }
        this.w("\")" as u8*);
        sep = true;
      }
      if (fn.cc == CC_SYSV) { if (sep) this.w(", " as u8*); this.w("sysv_abi" as u8*); sep = true; }
      else if (fn.cc == CC_WIN64) { if (sep) this.w(", " as u8*); this.w("ms_abi" as u8*); sep = true; }
      else if (fn.cc == CC_STDCALL) { if (sep) this.w(", " as u8*); this.w("stdcall" as u8*); sep = true; }
      this.w("))\n#endif\n" as u8*);
    }
  }

  emitFuncSig(fn: MirFunc, isStatic: bool): void {
    let effStatic = isStatic && !this.fnHasExternalAttr(fn);
    if (effStatic && !this.splitMode) this.w("static " as u8*);
    this.w(mirCTypeStr(this.mod, fn.retTy));
    this.wb(32);
    this.wFn(fn.id);
    this.wb(40);
    if (fn.paramCount == 0) {
      this.w("void" as u8*);
    } else {
      for (let pi = 0; pi < fn.paramCount; pi += 1) {
        if (pi > 0) this.w(", " as u8*);
        let pv = fn.paramValStart + pi;
        unsafe { this.w(mirCTypeStr(this.mod, fn.valTy[pv])); }
        this.wb(32);
        this.wVal(pv);
      }
    }
    this.wb(41);
  }

  emitImportStub(fn: MirFunc): void {
    if (!this.splitMode) this.w("static " as u8*);
    this.w(mirCTypeStr(this.mod, fn.retTy));
    this.wb(32);
    this.wFn(fn.id);
    this.wb(40);
    if (fn.paramCount == 0) {
      this.w("void" as u8*);
    } else {
      for (let pi = 0; pi < fn.paramCount; pi += 1) {
        if (pi > 0) this.w(", " as u8*);
        let pv = fn.paramValStart + pi;
        unsafe { this.w(mirCTypeStr(this.mod, fn.valTy[pv])); }
        this.wb(32);
        this.wVal(pi);
      }
    }
    this.wb(41);
    let sPtr = fn.impSymPtr if fn.impSymLen > 0 else fn.namePtr;
    let sLen = fn.impSymLen if fn.impSymLen > 0 else fn.nameLen;
    if (isNativeGcMode() && sPtr != 0) {
      if (sLen == 21 && bytesSliceEqual(sPtr, sLen as usize, "__ms_gc_write_barrier" as usize, 21)) {
        this.w(" {\n  __ms_gc_write_barrier((uint64_t)(uintptr_t)__v_0, (uint64_t)(uintptr_t)__v_1);\n}\n\n" as u8*);
        return;
      }
      if (sLen == 17 && bytesSliceEqual(sPtr, sLen as usize, "__ms_gc_safepoint" as usize, 17)) {
        this.w(" {\n  __ms_gc_safepoint();\n}\n\n" as u8*);
        return;
      }
      if (sLen == 20 && bytesSliceEqual(sPtr, sLen as usize, "__ms_gc_enter_native" as usize, 20)) {
        this.w(" {\n  __ms_gc_enter_native();\n}\n\n" as u8*);
        return;
      }
      if (sLen == 20 && bytesSliceEqual(sPtr, sLen as usize, "__ms_gc_leave_native" as usize, 20)) {
        this.w(" {\n  __ms_gc_leave_native();\n}\n\n" as u8*);
        return;
      }
    }
    // Forward `msc_cpp_*` symbols directly to `extern "C"` shims generated by `tools/cpp-bridge/bridge.mjs`.
    if (sPtr != 0 && sLen > 8 && bytesSliceEqual(sPtr, 8, "msc_cpp_" as usize, 8)) {
      this.w(" {\n#if !defined(MS_FREESTANDING)\n  extern " as u8*);
      let cppRetIsVoid = false;
      unsafe { cppRetIsVoid = fn.retTy == TY_MIR_VOID || this.mod.tyKind[fn.retTy] == MIR_TY_VOID; }
      this.w(mirCTypeStr(this.mod, fn.retTy));
      this.wb(32);
      unsafe { this.out.writeBytes(sPtr as u8*, sLen as isize); }
      this.wb(40);
      if (fn.paramCount == 0) {
        this.w("void" as u8*);
      } else {
        for (let pi = 0; pi < fn.paramCount; pi += 1) {
          if (pi > 0) this.w(", " as u8*);
          let pv = fn.paramValStart + pi;
          unsafe { this.w(mirCTypeStr(this.mod, fn.valTy[pv])); }
        }
      }
      this.w(");\n  " as u8*);
      if (!cppRetIsVoid) this.w("return " as u8*);
      unsafe { this.out.writeBytes(sPtr as u8*, sLen as isize); }
      this.wb(40);
      for (let pi = 0; pi < fn.paramCount; pi += 1) {
        if (pi > 0) this.w(", " as u8*);
        this.wVal(pi);
      }
      this.w(");\n#else\n  " as u8*);
      if (cppRetIsVoid) {
        this.w("__ms_trap();\n" as u8*);
      } else {
        this.w("return " as u8*);
        this.w(mirCZeroExpr(this.mod, fn.retTy));
        this.w(";\n" as u8*);
      }
      this.w("#endif\n}\n\n" as u8*);
      return;
    }
    unsafe { let retIsVoid = fn.retTy == TY_MIR_VOID || this.mod.tyKind[fn.retTy] == MIR_TY_VOID;
    emitC23ExternBridge(
      this.out,
      fn.impModPtr,
      fn.impModLen,
      sPtr,
      sLen,
      fn.paramCount,
      retIsVoid,
      mirCTypeStr(this.mod, fn.retTy),
      mirCZeroExpr(this.mod, fn.retTy),
      "__v_" as u8*
    ); }
    this.wb(10);
  }

  emitDebugLine(locId: i32): void {
    if (!this.emitDebugLines || locId <= 0 || locId >= this.mod.locCount) return;
    unsafe { let line = this.mod.locLine[locId];
    if (line <= 0 || line == this.lastLine) return;
    this.lastLine = line;
    this.w("#line " as u8*);
    this.wi(line); }
    this.wb(10);
  }

  emitEdgeCopies(fn: MirFunc, targetBlk: i32, argStart: i32, argCount: i32): void {
    if (argCount <= 0 || targetBlk < 0 || targetBlk >= fn.blkCount) return;
    unsafe { let pStart = fn.blkParamStart[targetBlk];
    let pCount = fn.blkParamCount[targetBlk];
    let n = argCount if argCount < pCount else pCount;
    if (n <= 0) return;
    if (n == 1) {
      let src = fn.argPool[argStart];
      let dst = fn.argPool[pStart];
      this.w("    " as u8*);
      this.wVal(dst);
      this.w(" = " as u8*);
      this.wVal(src);
      this.w(";\n" as u8*);
      return;
    }
    this.w("    {\n" as u8*);
    for (let i = 0; i < n; i += 1) {
      let src = fn.argPool[argStart + i];
      let dst = fn.argPool[pStart + i];
      this.w("      " as u8*);
      this.w(mirCTypeStr(this.mod, fn.valTy[dst]));
      this.w(" __pc_" as u8*);
      this.wi(i);
      this.w(" = " as u8*);
      this.wVal(src);
      this.w(";\n" as u8*);
    }
    for (let i = 0; i < n; i += 1) {
      let dst = fn.argPool[pStart + i];
      this.w("      " as u8*);
      this.wVal(dst);
      this.w(" = __pc_" as u8*);
      this.wi(i);
      this.w(";\n" as u8*);
    } }
    this.w("    }\n" as u8*);
  }

  emitFunctionBody(fn: MirFunc): void {
    let mod = this.mod;
    if (fn.paramCount >= 1 && c23BytesContains(fn.namePtr, fn.nameLen, "__vdisp_" as usize, 8)) {
      this.emitFuncAbiAttrs(fn, false);
      this.emitFuncSig(fn, fn.linkage != LINK_EXPORT);
      this.w(" {\n  if (MS_UNLIKELY(!__ms_inited)) __ms_init();\n  switch ((int32_t)" as u8*);
      this.wVal(fn.paramValStart);
      this.w(") {\n" as u8*);
      let retCls = mirCAbiClass(mod, fn.retTy);
      let isVoidRet = retCls == 0;
      let fwdCount = fn.paramCount - 1;
      for (let ci = 0; ci < mod.fnCount; ci += 1) {
        let cand = mod.getFunc(ci);
        if (cand.paramCount != fwdCount) continue;
        if (mirCAbiClass(mod, cand.retTy) != retCls) continue;
        let matchArgs = true;
        for (let k = 0; k < fwdCount; k += 1) {
          unsafe { if (mirCAbiClass(mod, cand.valTy[cand.paramValStart + k]) != mirCAbiClass(mod, fn.valTy[fn.paramValStart + 1 + k])) {
            matchArgs = false;
            break;
          } }
        }
        if (!matchArgs) continue;
        this.w("    case " as u8*); this.wi(cand.id); this.w(": " as u8*);
        if (!isVoidRet) {
          if (retCls == 5) {
            this.w("return MS_VBITCAST(" as u8*);
            this.w(mirCTypeStr(mod, fn.retTy));
            this.w(", " as u8*);
          } else {
            this.w("return (" as u8*);
            this.w(mirCTypeStr(mod, fn.retTy));
            this.w(")(" as u8*);
          }
        }
        this.wFn(cand.id);
        this.w("(" as u8*);
        for (let k = 0; k < fwdCount; k += 1) {
          if (k > 0) this.w(", " as u8*);
          unsafe { let cPTy = cand.valTy[cand.paramValStart + k];
          let cCls = mirCAbiClass(mod, cPTy);
          if (cCls == 5) {
            this.w("MS_VBITCAST(" as u8*);
            this.w(mirCTypeStr(mod, cPTy));
            this.w(", " as u8*);
            this.wVal(fn.paramValStart + 1 + k);
            this.w(")" as u8*);
          } else {
            this.w("(" as u8*);
            this.w(mirCTypeStr(mod, cPTy));
            this.w(")" as u8*);
            this.wVal(fn.paramValStart + 1 + k);
          } }
        }
        if (!isVoidRet) this.w("));\n" as u8*);
        else this.w("); return;\n" as u8*);
      }
      this.w("    default: __builtin_trap();\n  }\n}\n\n" as u8*);
      return;
    }
    let vc = fn.valCount;
    this.lastLine = -1;

    // 1. Identify promotable scalar STACK_SLOTs (imm64 == 0, extra == 0, only non-volatile STACK_LOAD/STORE).
    unsafe { let slotPromoted = alloc(((vc + 1) as usize) * 4) as i32*;
    for (let i = 0; i <= vc; i += 1) slotPromoted[i] = 0;
    let anySlot = false;
    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        if ((fn.instOp[ii] as i32) == MIR_OP_STACK_SLOT && fn.instImm64[ii] == (0 as i64) && fn.instExtra[ii] == 0) {
          let dst = fn.instDstVal[ii];
          if (dst >= 0 && dst < vc) { slotPromoted[dst] = 1; anySlot = true; }
        }
        ii = fn.instNext[ii];
      }
    }
    if (anySlot) {
      for (let bi = 0; bi < fn.blkCount; bi += 1) {
        let ii = fn.blkFirstInst[bi];
        while (ii >= 0) {
          let op = fn.instOp[ii] as i32;
          let ac = fn.instArgCount[ii] as i32;
          let ast = fn.instArgStart[ii];
          for (let k = 0; k < ac; k += 1) {
            let av = fn.argPool[ast + k];
            if (av >= 0 && av < vc && slotPromoted[av] == 1) {
              let ok = !instIsVolatile(fn.instFlags[ii] as i32) && ((op == MIR_OP_STACK_LOAD && k == 0) || (op == MIR_OP_STACK_STORE && k == 0));
              if (!ok) slotPromoted[av] = 0;
            }
          }
          ii = fn.instNext[ii];
        }
        let top = fn.blkTermOp[bi];
        if (top == TERM_BR || top == TERM_SWITCH) {
          let cv = fn.blkCondVal[bi];
          if (cv >= 0 && cv < vc) slotPromoted[cv] = 0;
        } else if (top == TERM_RET) {
          let rv = fn.blkRetVal[bi];
          if (rv >= 0 && rv < vc) slotPromoted[rv] = 0;
        }
        let a0s = fn.blkArg0Start[bi];
        for (let k = 0; k < fn.blkArg0Count[bi]; k += 1) {
          let av = fn.argPool[a0s + k];
          if (av >= 0 && av < vc) slotPromoted[av] = 0;
        }
        let a1s = fn.blkArg1Start[bi];
        for (let k = 0; k < fn.blkArg1Count[bi]; k += 1) {
          let av = fn.argPool[a1s + k];
          if (av >= 0 && av < vc) slotPromoted[av] = 0;
        }
      }
    }

    let isClosureBox = c23BytesStartsWith(fn.namePtr, fn.nameLen, "_lmb_" as usize, 5) ||
      c23BytesStartsWith(fn.namePtr, fn.nameLen, "_fnw_" as usize, 5);
    let hasOwnRetSlot = false;
    let usesCalleeOrLocalStack = false;
    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        if (op == MIR_OP_STACK_SLOT) {
          let dst = fn.instDstVal[ii];
          let isProm = dst >= 0 && dst < vc && slotPromoted[dst] == 1;
          if (fn.instImm64[ii] == (3 as i64)) hasOwnRetSlot = true;
          else if (!isProm && fn.instImm64[ii] != (2 as i64) && fn.instImm64[ii] != (4 as i64)) usesCalleeOrLocalStack = true;
        } else if (
          op == MIR_OP_CALL_INDIRECT ||
          (op == MIR_OP_BUILTIN &&
            (fn.instExtra[ii] == BUILTIN_STACK_ALLOC ||
              fn.instExtra[ii] == BUILTIN_CALL_INDIRECT1 ||
              fn.instExtra[ii] == BUILTIN_CALL_INDIRECT_RANGE ||
              fn.instExtra[ii] == BUILTIN_MIR_SP_SAVE ||
              fn.instExtra[ii] == BUILTIN_MIR_SP_RESTORE))
        ) {
          usesCalleeOrLocalStack = true;
        } else if (op == MIR_OP_CALL) {
          let callee = fn.instExtra[ii];
          if (callee >= 0 && callee < mod.fnCount && this.fnHasRetSlot[callee] != (0 as u8)) {
            usesCalleeOrLocalStack = true;
          }
        }
        ii = fn.instNext[ii];
      }
    }
    let usesShadow = hasOwnRetSlot || (!isClosureBox && usesCalleeOrLocalStack);

    let isNaked = (fn.fnFlags & FN_FLAG_NAKED) != 0;
    this.emitFuncAbiAttrs(fn, false);
    this.emitFuncSig(fn, fn.linkage != LINK_EXPORT);
    this.w(" {\n" as u8*);
    if (!isNaked) {
      this.w("  if (MS_UNLIKELY(!__ms_inited)) __ms_init();\n" as u8*);
      if (usesShadow) this.w("  uint32_t __ms_saved_sp = __ms_sp;\n" as u8*);
    }

    // Mark entry params so we don't redeclare them.
    let isEntryParam = alloc(((vc + 1) as usize) * 4) as i32*;
    for (let i = 0; i <= vc; i += 1) isEntryParam[i] = 0;
    for (let pi = 0; pi < fn.paramCount; pi += 1) {
      let pv = fn.paramValStart + pi;
      if (pv >= 0 && pv < vc) isEntryParam[pv] = 1;
    }

    // Declare locals for block params, live SSA values, and promoted scalar STACK_SLOTs.
    let declared = alloc(((vc + 1) as usize) * 4) as i32*;
    for (let i = 0; i <= vc; i += 1) declared[i] = isEntryParam[i];

    let fnHasSetjmp = false;
    for (let bi0 = 0; bi0 < fn.blkCount && !fnHasSetjmp; bi0 += 1) {
      let ii0 = fn.blkFirstInst[bi0];
      while (ii0 >= 0) {
        if ((fn.instOp[ii0] as i32) == MIR_OP_BUILTIN && fn.instExtra[ii0] == BUILTIN_SETJMP) {
          fnHasSetjmp = true;
          break;
        }
        ii0 = fn.instNext[ii0];
      }
    }

    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      let bps = fn.blkParamStart[bi];
      let bpc = fn.blkParamCount[bi];
      for (let pi = 0; pi < bpc; pi += 1) {
        let pv = fn.argPool[bps + pi];
        if (pv >= 0 && pv < vc && declared[pv] == 0 && fn.valTy[pv] != TY_MIR_VOID) {
          declared[pv] = 1;
          this.w("  " as u8*);
          if (fnHasSetjmp) this.w("volatile " as u8*);
          this.w(mirCTypeStr(mod, fn.valTy[pv]));
          this.wb(32);
          this.wVal(pv);
          this.w(" = " as u8*);
          this.w(mirCZeroExpr(mod, fn.valTy[pv]));
          this.w(";\n" as u8*);
        }
      }
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let dst = fn.instDstVal[ii];
        if (dst >= 0 && dst < vc && declared[dst] == 0) {
          if (slotPromoted[dst] == 1) {
            declared[dst] = 1;
            let pTy = fn.valTy[dst];
            let eTy = mod.tyElem[pTy] if (pTy >= 0 && pTy < mod.tyCount && mod.tyKind[pTy] == MIR_TY_PTR) else TY_MIR_I32;
            this.w("  " as u8*);
            if (fnHasSetjmp) this.w("volatile " as u8*);
            this.w(mirCTypeStr(mod, eTy));
            this.wb(32);
            this.wSlot(dst);
            this.w(" = " as u8*);
            this.w(mirCZeroExpr(mod, eTy));
            this.w(";\n" as u8*);
          } else if (fn.valTy[dst] != TY_MIR_VOID && mod.tyKind[fn.valTy[dst]] != MIR_TY_VOID) {
            declared[dst] = 1;
            this.w("  " as u8*);
            if (fnHasSetjmp) this.w("volatile " as u8*);
            this.w(mirCTypeStr(mod, fn.valTy[dst]));
            this.wb(32);
            this.wVal(dst);
            this.w(" = " as u8*);
            this.w(mirCZeroExpr(mod, fn.valTy[dst]));
            this.w(";\n" as u8*);
          }
        }
        ii = fn.instNext[ii];
      }
    }

    // Collect MIR_TY_GCREF params, locals, and promoted slots live across calls/safepoints for Henderson shadow stack.
    let gcRootVals: i32* = 0 as i32*;
    let gcRootIsSlot: u8* = 0 as u8*;
    let gcRootCount: i32 = 0;
    if (isNativeGcMode() && !isGcRuntimeHelperName(fn.namePtr, fn.nameLen)) {
      let hasCallOrSp = false;
      for (let bi = 0; bi < fn.blkCount; bi += 1) {
        let ii = fn.blkFirstInst[bi];
        while (ii >= 0) {
          let iop = fn.instOp[ii] as i32;
          if (iop == MIR_OP_CALL || iop == MIR_OP_CALL_INDIRECT || iop == MIR_OP_GC_NEW) {
            hasCallOrSp = true;
            break;
          }
          ii = fn.instNext[ii];
        }
        if (hasCallOrSp) break;
      }
      if (hasCallOrSp && vc > 0) {
        let cand = alloc((vc as usize) * 4) as i32*;
        let candIsSlot = alloc(vc as usize) as u8*;
        let cCount = 0;
        for (let v = 0; v < vc; v += 1) {
          let vTy = fn.valTy[v];
          if (slotPromoted[v] == 1 && vTy >= 0 && vTy < mod.tyCount && mod.tyKind[vTy] == MIR_TY_PTR) {
            let eTy = mod.tyElem[vTy];
            if (eTy >= 0 && eTy < mod.tyCount && mod.tyKind[eTy] == MIR_TY_GCREF) {
              cand[cCount] = v;
              candIsSlot[cCount] = 1u8;
              cCount += 1;
            }
          } else if (
            (declared[v] != 0 || fn.valIsParam[v] != 0u8) &&
            vTy >= 0 && vTy < mod.tyCount && mod.tyKind[vTy] == MIR_TY_GCREF
          ) {
            cand[cCount] = v;
            candIsSlot[cCount] = 0u8;
            cCount += 1;
          }
        }
        if (cCount > 0) {
          gcRootVals = cand;
          gcRootIsSlot = candIsSlot;
          gcRootCount = cCount;
          this.w("  struct { struct MsGcFrame *prev; uint32_t numRoots; void *roots[" as u8*);
          this.wi(gcRootCount);
          this.w("]; } __gcf_raw = { NULL, " as u8*);
          this.wi(gcRootCount);
          this.w("u, { " as u8*);
          for (let ri = 0; ri < gcRootCount; ri += 1) {
            if (ri > 0) this.w(", " as u8*);
            this.w("NULL" as u8*);
          }
          this.w(" } };\n  MsGcFrame *__gcf = (MsGcFrame *)&__gcf_raw;\n  __ms_gc_push_frame(__gcf);\n" as u8*);
        }
      }
    }

    // Emit blocks
    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      if (fn.blkCount > 1 || bi > 0) {
        this.w("bb" as u8*);
        this.wi(bi);
        this.w(": ;\n" as u8*);
      }
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let syncGc = false;
        let iop = fn.instOp[ii] as i32;
        if (gcRootCount > 0 && (iop == MIR_OP_CALL || iop == MIR_OP_CALL_INDIRECT || iop == MIR_OP_GC_NEW)) {
          syncGc = true;
          for (let ri = 0; ri < gcRootCount; ri += 1) {
            this.w("  __gcf_raw.roots[" as u8*);
            this.wi(ri);
            this.w("] = (void *)(uintptr_t)" as u8*);
            if (gcRootIsSlot[ri] != 0u8) this.wSlot(gcRootVals[ri]);
            else this.wVal(gcRootVals[ri]);
            this.w(";\n" as u8*);
          }
        }
        this.emitInst(fn, ii, slotPromoted);
        if (syncGc) {
          let callDst = fn.instDstVal[ii];
          for (let ri = 0; ri < gcRootCount; ri += 1) {
            let rv = gcRootVals[ri];
            let isSl = gcRootIsSlot[ri] != 0u8;
            if (!isSl && rv == callDst) continue;
            this.w("  " as u8*);
            if (isSl) this.wSlot(rv);
            else this.wVal(rv);
            this.w(" = (uintptr_t)__gcf_raw.roots[" as u8*);
            this.wi(ri);
            this.w("];\n" as u8*);
          }
        }
        ii = fn.instNext[ii];
      }
      let top = fn.blkTermOp[bi];
      if (top == TERM_JMP) {
        let s0 = fn.blkSucc0[bi];
        this.emitEdgeCopies(fn, s0, fn.blkArg0Start[bi], fn.blkArg0Count[bi]);
        this.w("  goto bb" as u8*); this.wi(s0); this.w(";\n" as u8*);
      } else if (top == TERM_BR) {
        let cv = fn.blkCondVal[bi];
        let s0 = fn.blkSucc0[bi];
        let s1 = fn.blkSucc1[bi];
        this.w("  if (" as u8*); this.wVal(cv); this.w(") {\n" as u8*);
        this.emitEdgeCopies(fn, s0, fn.blkArg0Start[bi], fn.blkArg0Count[bi]);
        this.w("    goto bb" as u8*); this.wi(s0); this.w(";\n" as u8*);
        this.w("  } else {\n" as u8*);
        this.emitEdgeCopies(fn, s1, fn.blkArg1Start[bi], fn.blkArg1Count[bi]);
        this.w("    goto bb" as u8*); this.wi(s1); this.w(";\n  }\n" as u8*);
      } else if (top == TERM_SWITCH) {
        let cv = fn.blkCondVal[bi];
        let swStart = fn.blkSwitchStart[bi];
        let swCount = fn.blkSwitchCount[bi];
        let useThreaded = false;
        let maxCaseV = 0;
        if (fn.blkIsThreaded(bi) && swCount >= 2) {
          let minV: i64 = fn.switchVals[swStart];
          let maxV: i64 = fn.switchVals[swStart];
          for (let k = 1; k < swCount; k += 1) {
            let v = fn.switchVals[swStart + k];
            if (v < minV) minV = v;
            if (v > maxV) maxV = v;
          }
          if (minV >= (0 as i64) && maxV < (256 as i64)) {
            useThreaded = true;
            maxCaseV = maxV as i32;
          }
        }
        if (useThreaded) {
          let defBlk = fn.blkSucc0[bi];
          let tblLen = maxCaseV + 1;
          this.w("#if defined(__GNUC__) || defined(__clang__)\n" as u8*);
          this.w("  static void *const __ms_disp_b" as u8*); this.wi(bi);
          this.w("[" as u8*); this.wi(tblLen); this.w("] = {\n" as u8*);
          for (let tv = 0; tv < tblLen; tv += 1) {
            let tgt = defBlk;
            for (let k = 0; k < swCount; k += 1) {
              if (fn.switchVals[swStart + k] == (tv as i64)) {
                tgt = fn.switchTargets[swStart + k];
                break;
              }
            }
            this.w("    &&bb" as u8*); this.wi(tgt);
            if (tv + 1 < tblLen) this.w("," as u8*);
            this.w("\n" as u8*);
          }
          this.w("  };\n" as u8*);
          this.w("  if ((uint64_t)(" as u8*); this.wVal(cv); this.w(") < " as u8*); this.wi(tblLen);
          this.w("ULL) goto *__ms_disp_b" as u8*); this.wi(bi);
          this.w("[(uint32_t)(" as u8*); this.wVal(cv); this.w(")];\n" as u8*);
          this.w("  goto bb" as u8*); this.wi(defBlk); this.w(";\n" as u8*);
          this.w("#else\n" as u8*);
        }
        this.w("  switch (" as u8*); this.wVal(cv); this.w(") {\n" as u8*);
        for (let k = 0; k < swCount; k += 1) {
          this.w("    case " as u8*);
          if (mirIsI64C(mod, fn.valTy[cv])) { this.wi64(fn.switchVals[swStart + k]); this.w("LL" as u8*); }
          else this.wi(fn.switchVals[swStart + k] as i32);
          this.w(": goto bb" as u8*); this.wi(fn.switchTargets[swStart + k]); this.w(";\n" as u8*);
        }
        this.w("    default: goto bb" as u8*); this.wi(fn.blkSucc0[bi]); this.w(";\n  }\n" as u8*);
        if (useThreaded) {
          this.w("#endif\n" as u8*);
        }
      } else if (top == TERM_RET) {
        if (gcRootCount > 0) this.w("  __ms_gc_pop_frame(__gcf);\n" as u8*);
        if (usesShadow) this.w("  __ms_sp = __ms_saved_sp;\n" as u8*);
        if (fn.retTy != TY_MIR_VOID && mod.tyKind[fn.retTy] != MIR_TY_VOID) {
          this.w("  return " as u8*); this.wVal(fn.blkRetVal[bi]); this.w(";\n" as u8*);
        } else {
          this.w("  return;\n" as u8*);
        }
      } else if (top == TERM_UNREACHABLE) {
        this.w("  __builtin_trap();\n" as u8*);
      }
    }
    if (fn.blkCount == 0 && fn.retTy != TY_MIR_VOID && mod.tyKind[fn.retTy] != MIR_TY_VOID) {
      this.w("  __builtin_trap();\n" as u8*);
    } }
    this.w("}\n\n" as u8*);
  }

  private emitInst(fn: MirFunc, ii: i32, slotPromoted: i32*): void {
    let mod = this.mod;
    unsafe {
      let op = fn.instOp[ii] as i32;
      let ty = fn.instTy[ii];
      let dst = fn.instDstVal[ii];
      let ast = fn.instArgStart[ii];
      let ac = fn.instArgCount[ii] as i32;
      let ex = fn.instExtra[ii];
      let imm = fn.instImm64[ii];

      this.emitDebugLine(fn.getInstLocId(ii));

      switch (op) {
        case MIR_OP_NOP:
        case MIR_OP_PROVED_GUARD:
          return;
        case MIR_OP_CONST_INT:
        case MIR_OP_CONST_BOOL:
        case MIR_OP_CONST_FLOAT:
        case MIR_OP_CONST_NULL:
        case MIR_OP_STR_ADDR:
        case MIR_OP_FN_ADDR:
        case MIR_OP_COPY:
        case MIR_OP_SELECT:
        case MIR_OP_SELECT_CT:
          this.emitInstConstOrSelect(fn, ii);
          return;
        case MIR_OP_ADD:
        case MIR_OP_SUB:
        case MIR_OP_MUL:
        case MIR_OP_AND:
        case MIR_OP_OR:
        case MIR_OP_XOR:
        case MIR_OP_SHL:
        case MIR_OP_LSHR:
        case MIR_OP_ASHR:
        case MIR_OP_UDIV:
        case MIR_OP_UREM:
        case MIR_OP_SDIV:
        case MIR_OP_SREM:
        case MIR_OP_NEG:
        case MIR_OP_BITNOT:
        case MIR_OP_LNOT:
          this.emitInstIntAlu(fn, ii);
          return;
        case MIR_OP_FADD:
        case MIR_OP_FSUB:
        case MIR_OP_FMUL:
        case MIR_OP_FDIV:
        case MIR_OP_FREM:
        case MIR_OP_FMA:
        case MIR_OP_FNEG:
        case MIR_OP_ICMP:
        case MIR_OP_FCMP:
        case MIR_OP_CAST:
          this.emitInstFloatAndCmp(fn, ii);
          return;
        case MIR_OP_STACK_SLOT:
        case MIR_OP_STACK_LOAD:
        case MIR_OP_STACK_STORE:
        case MIR_OP_LOAD:
        case MIR_OP_STORE:
        case MIR_OP_FIELD_ADDR:
        case MIR_OP_INDEX_ADDR:
        case MIR_OP_GLOBAL_LOAD:
        case MIR_OP_GLOBAL_STORE:
        case MIR_OP_MEM_COPY:
        case MIR_OP_MEM_FILL:
        case MIR_OP_MEM_ZEROIZE:
        case MIR_OP_MEM_GROW:
        case MIR_OP_CALL:
        case MIR_OP_CALL_INDIRECT:
        case MIR_OP_ATOMIC_LOAD:
        case MIR_OP_ATOMIC_STORE:
        case MIR_OP_ATOMIC_CAS:
        case MIR_OP_ATOMIC_RMW:
        case MIR_OP_FENCE:
        case MIR_OP_BARRIER:
        case MIR_OP_SUBGROUP_OP:
        case MIR_OP_GC_NEW:
        case MIR_OP_GC_GET:
        case MIR_OP_GC_SET:
          this.emitInstMemoryAndCall(fn, ii, slotPromoted);
          return;
        case MIR_OP_VEC_OP:
          this.emitVecOp(fn, ex, ty, dst, ast, ac, imm);
          return;
        case MIR_OP_BUILTIN:
          this.emitBuiltin(fn, ex, ty, dst, ast, ac, imm);
          return;
        default: {
          if (dst >= 0 && ty != TY_MIR_VOID && mod.tyKind[ty] != MIR_TY_VOID) {
            this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*); this.w(mirCZeroExpr(mod, ty)); this.w(";
" as u8*);
          }
          return;
        }
      }
    }
  }

  private emitInstConstOrSelect(fn: MirFunc, ii: i32): void {
    let mod = this.mod;
    unsafe {
      let op = fn.instOp[ii] as i32;
      let ty = fn.instTy[ii];
      let dst = fn.instDstVal[ii];
      let ast = fn.instArgStart[ii];
      let ac = fn.instArgCount[ii] as i32;
      let ex = fn.instExtra[ii];
      let imm = fn.instImm64[ii];
      let isVol = instIsVolatile(fn.instFlags[ii] as i32);
      switch (op) {
      case MIR_OP_CONST_INT: {
        this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*); this.wIntLit(ty, imm); this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_CONST_BOOL: {
        this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*); this.w(("true;\n" as u8*) if imm != (0 as i64) else ("false;\n" as u8*));
        return;
      }
      case MIR_OP_CONST_FLOAT: {
        this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*); this.wFloatLit(ty, imm); this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_CONST_NULL: {
        this.w("  " as u8*); this.wVal(dst); this.w(" = 0u;\n" as u8*);
        return;
      }
      case MIR_OP_STR_ADDR: {
        this.w("  " as u8*); this.wVal(dst); this.w(" = MS_PTR_FROM_MEM(" as u8*); this.wi(imm as i32); this.w("u);\n" as u8*);
        return;
      }
      case MIR_OP_FN_ADDR: {
        this.w("  " as u8*); this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(")" as u8*); this.wi(imm as i32); this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_COPY: {
        this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*); this.wVal(fn.argPool[ast]); this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_SELECT: {
        this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*);
        this.wVal(fn.argPool[ast]); this.w(" ? " as u8*);
        this.wVal(fn.argPool[ast + 1]); this.w(" : " as u8*);
        this.wVal(fn.argPool[ast + 2]); this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_SELECT_CT: {
        this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*);
        if (mirIsF64C(mod, ty)) this.w("ms_select_ct_f64(" as u8*);
        else if (mirIsF32C(mod, ty)) this.w("ms_select_ct_f32(" as u8*);
        else if (mirIsI64C(mod, ty)) this.w("ms_select_ct_i64(" as u8*);
        else this.w("ms_select_ct_i32(" as u8*);
        this.wVal(fn.argPool[ast]); this.w(", " as u8*);
        this.wVal(fn.argPool[ast + 1]); this.w(", " as u8*);
        this.wVal(fn.argPool[ast + 2]); this.w(");\n" as u8*);
        return;
      }
        default: return;
      }
    }
  }

  private emitInstIntAlu(fn: MirFunc, ii: i32): void {
    let mod = this.mod;
    unsafe {
      let op = fn.instOp[ii] as i32;
      let ty = fn.instTy[ii];
      let dst = fn.instDstVal[ii];
      let ast = fn.instArgStart[ii];
      let ac = fn.instArgCount[ii] as i32;
      let ex = fn.instExtra[ii];
      let imm = fn.instImm64[ii];
      let isVol = instIsVolatile(fn.instFlags[ii] as i32);
      switch (op) {
      case MIR_OP_ADD:
      case MIR_OP_SUB:
      case MIR_OP_MUL:
      case MIR_OP_AND:
      case MIR_OP_OR:
      case MIR_OP_XOR:
      case MIR_OP_SHL:
      case MIR_OP_LSHR:
      case MIR_OP_UDIV:
      case MIR_OP_UREM: {
        let is64 = mirIsI64C(mod, ty);
        let lv = fn.argPool[ast];
        let rv = fn.argPool[ast + 1];
        if (
          (op == MIR_OP_ADD || op == MIR_OP_SUB || op == MIR_OP_MUL) &&
          instOvfMode(fn.instFlags[ii] as i32) == OVF_TRAP &&
          mirIsSignedC(mod, ty) &&
          ty >= 0 && ty < mod.tyCount && mod.tyKind[ty] == MIR_TY_INT &&
          (mod.tyBits[ty] == 32 || mod.tyBits[ty] == 64)
        ) {
          this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*);
          if (op == MIR_OP_ADD) this.w("ms_checked_add_i64(" as u8* if is64 else "ms_checked_add_i32(" as u8*);
          else if (op == MIR_OP_SUB) this.w("ms_checked_sub_i64(" as u8* if is64 else "ms_checked_sub_i32(" as u8*);
          else this.w("ms_checked_mul_i64(" as u8* if is64 else "ms_checked_mul_i32(" as u8*);
          this.wVal(lv); this.w(", " as u8*); this.wVal(rv); this.w(");\n" as u8*);
          return;
        }
        if (op == MIR_OP_UDIV || op == MIR_OP_UREM) {
          let rDef = fn.valDefInst[rv];
          let rIsConst = rDef >= 0 && (fn.instOp[rDef] as i32) == MIR_OP_CONST_INT;
          let rNonZero = (rIsConst && fn.instImm64[rDef] != (0 as i64)) || (fn.getValFlags(rv) & VF_NONZERO) != 0;
          let dstNoTrap = (fn.getValFlags(dst) & VF_NOTRAP) != 0;
          let uCastD = "(uint64_t)" as u8* if is64 else "(uint32_t)" as u8*;
          if (rNonZero || dstNoTrap) {
            if (!rIsConst) {
              this.w("  MS_ASSUME(" as u8*); this.w(uCastD); this.wVal(rv);
              this.w(" != 0ULL);\n" as u8* if is64 else " != 0u);\n" as u8*);
            }
            this.w("  " as u8*); this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty));
            this.w(")(" as u8*); this.w(uCastD); this.wVal(lv);
            this.w(" / " as u8* if op == MIR_OP_UDIV else " % " as u8*);
            this.w(uCastD); this.wVal(rv); this.w(");\n" as u8*);
            return;
          }
          this.w("  " as u8*); this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(")" as u8*);
          if (op == MIR_OP_UDIV) this.w("ms_i64_div_u(" as u8* if is64 else "ms_i32_div_u(" as u8*);
          else this.w("ms_i64_rem_u(" as u8* if is64 else "ms_i32_rem_u(" as u8*);
          this.w(uCastD);
          this.wVal(lv); this.w(", " as u8*);
          this.w(uCastD);
          this.wVal(rv); this.w(");\n" as u8*);
          return;
        }
        let uCast = ("(uint64_t)" as u8*) if is64 else ("(uint32_t)" as u8*);
        let shMask = (" & 63u)" as u8*) if is64 else (" & 31u)" as u8*);
        this.w("  " as u8*); this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(")(" as u8*);
        this.w(uCast); this.wVal(lv);
        if (op == MIR_OP_ADD) this.w(" + " as u8*);
        else if (op == MIR_OP_SUB) this.w(" - " as u8*);
        else if (op == MIR_OP_MUL) this.w(" * " as u8*);
        else if (op == MIR_OP_AND) this.w(" & " as u8*);
        else if (op == MIR_OP_OR) this.w(" | " as u8*);
        else if (op == MIR_OP_XOR) this.w(" ^ " as u8*);
        else if (op == MIR_OP_SHL) this.w(" << " as u8*);
        else this.w(" >> " as u8*);
        if (op == MIR_OP_SHL || op == MIR_OP_LSHR) {
          this.w("(" as u8*); this.w(uCast); this.wVal(rv); this.w(shMask);
        } else {
          this.w(uCast); this.wVal(rv);
        }
        this.w(");\n" as u8*);
        return;
      }
      case MIR_OP_SDIV:
      case MIR_OP_SREM: {
        let is64 = mirIsI64C(mod, ty);
        let lv = fn.argPool[ast];
        let rv = fn.argPool[ast + 1];
        let rDef = fn.valDefInst[rv];
        let rIsConst = rDef >= 0 && (fn.instOp[rDef] as i32) == MIR_OP_CONST_INT;
        let rConstVal = fn.instImm64[rDef] if rIsConst else (0 as i64);
        let rNonZero = (rIsConst && rConstVal != (0 as i64)) || (fn.getValFlags(rv) & VF_NONZERO) != 0;
        let rNotNegOne = rIsConst && rConstVal != (-1 as i64);
        let dstNoTrap = (fn.getValFlags(dst) & VF_NOTRAP) != 0;
        let sCastD = "(int64_t)" as u8* if is64 else "(int32_t)" as u8*;
        let minLit = "INT64_MIN" as u8* if is64 else "INT32_MIN" as u8*;
        if ((rNonZero || dstNoTrap) && (rNotNegOne || dstNoTrap)) {
          if (!rIsConst) {
            this.w("  MS_ASSUME(" as u8*); this.w(sCastD); this.wVal(rv); this.w(" != 0);\n" as u8*);
          }
          this.w("  " as u8*); this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty));
          this.w(")(" as u8*); this.w(sCastD); this.wVal(lv);
          this.w(" / " as u8* if op == MIR_OP_SDIV else " % " as u8*);
          this.w(sCastD); this.wVal(rv); this.w(");\n" as u8*);
          return;
        }
        if (rNonZero || dstNoTrap) {
          if (!rIsConst) {
            this.w("  MS_ASSUME(" as u8*); this.w(sCastD); this.wVal(rv); this.w(" != 0);\n" as u8*);
          }
          if (op == MIR_OP_SDIV) {
            this.w("  if (MS_UNLIKELY(" as u8*); this.w(sCastD); this.wVal(lv); this.w(" == " as u8*);
            this.w(minLit); this.w(" && " as u8*); this.w(sCastD); this.wVal(rv);
            this.w(" == -1)) __ms_trap();\n" as u8*);
            this.w("  " as u8*); this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty));
            this.w(")(" as u8*); this.w(sCastD); this.wVal(lv); this.w(" / " as u8*);
            this.w(sCastD); this.wVal(rv); this.w(");\n" as u8*);
          } else {
            this.w("  " as u8*); this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty));
            this.w(")(MS_UNLIKELY(" as u8*); this.w(sCastD); this.wVal(lv); this.w(" == " as u8*);
            this.w(minLit); this.w(" && " as u8*); this.w(sCastD); this.wVal(rv);
            this.w(" == -1) ? 0 : (" as u8*); this.w(sCastD); this.wVal(lv); this.w(" % " as u8*);
            this.w(sCastD); this.wVal(rv); this.w("));\n" as u8*);
          }
          return;
        }
        this.w("  " as u8*); this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(")" as u8*);
        if (op == MIR_OP_SDIV) this.w("ms_i64_div_s(" as u8* if is64 else "ms_i32_div_s(" as u8*);
        else this.w("ms_i64_rem_s(" as u8* if is64 else "ms_i32_rem_s(" as u8*);
        this.wVal(lv); this.w(", " as u8*); this.wVal(rv); this.w(");\n" as u8*);
        return;
      }
      case MIR_OP_ASHR: {
        let is64 = mirIsI64C(mod, ty);
        this.w("  " as u8*); this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(")" as u8*);
        this.w("ms_i64_shr_s(" as u8* if is64 else "ms_i32_shr_s(" as u8*);
        this.wVal(fn.argPool[ast]); this.w(", " as u8*); this.wVal(fn.argPool[ast + 1]); this.w(");\n" as u8*);
        return;
      }
      case MIR_OP_NEG: {
        let is64 = mirIsI64C(mod, ty);
        let uCast = ("(uint64_t)" as u8*) if is64 else ("(uint32_t)" as u8*);
        this.w("  " as u8*); this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty));
        this.w(")((" as u8*); this.w("uint64_t" as u8* if is64 else "uint32_t" as u8*);
        this.w(")0 - " as u8*); this.w(uCast); this.wVal(fn.argPool[ast]); this.w(");\n" as u8*);
        return;
      }
      case MIR_OP_BITNOT: {
        this.w("  " as u8*); this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty));
        this.w(")(~" as u8*); this.wVal(fn.argPool[ast]); this.w(");\n" as u8*);
        return;
      }
      case MIR_OP_LNOT: {
        this.w("  " as u8*); this.wVal(dst); this.w(" = !" as u8*); this.wVal(fn.argPool[ast]); this.w(";\n" as u8*);
        return;
      }
        default: return;
      }
    }
  }

  private emitInstFloatAndCmp(fn: MirFunc, ii: i32): void {
    let mod = this.mod;
    unsafe {
      let op = fn.instOp[ii] as i32;
      let ty = fn.instTy[ii];
      let dst = fn.instDstVal[ii];
      let ast = fn.instArgStart[ii];
      let ac = fn.instArgCount[ii] as i32;
      let ex = fn.instExtra[ii];
      let imm = fn.instImm64[ii];
      let isVol = instIsVolatile(fn.instFlags[ii] as i32);
      switch (op) {
      case MIR_OP_FADD:
      case MIR_OP_FSUB:
      case MIR_OP_FMUL:
      case MIR_OP_FDIV: {
        this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*); this.wVal(fn.argPool[ast]);
        if (op == MIR_OP_FADD) this.w(" + " as u8*);
        else if (op == MIR_OP_FSUB) this.w(" - " as u8*);
        else if (op == MIR_OP_FMUL) this.w(" * " as u8*);
        else this.w(" / " as u8*);
        this.wVal(fn.argPool[ast + 1]); this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_FREM: {
        this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*);
        this.w("ms_frem_f32(" as u8* if mirIsF32C(mod, ty) else "ms_frem_f64(" as u8*);
        this.wVal(fn.argPool[ast]); this.w(", " as u8*); this.wVal(fn.argPool[ast + 1]); this.w(");\n" as u8*);
        return;
      }
      case MIR_OP_FMA: {
        this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*);
        this.wVal(fn.argPool[ast]); this.w(" * " as u8*);
        this.wVal(fn.argPool[ast + 1]); this.w(" + " as u8*);
        this.wVal(fn.argPool[ast + 2]); this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_FNEG: {
        this.w("  " as u8*); this.wVal(dst); this.w(" = -" as u8*); this.wVal(fn.argPool[ast]); this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_ICMP: {
        let lv = fn.argPool[ast];
        let rv = fn.argPool[ast + 1];
        let lTy = fn.valTy[lv];
        let rTy = fn.valTy[rv];
        let isGc = isNativeGcMode() && (
          (lTy >= 0 && lTy < mod.tyCount && mod.tyKind[lTy] == MIR_TY_GCREF) ||
          (rTy >= 0 && rTy < mod.tyCount && mod.tyKind[rTy] == MIR_TY_GCREF)
        );
        let is64 = mirIsI64C(mod, lTy);
        let uns = mirCmpIsUnsigned(ex);
        let castStr = ("(uintptr_t)" as u8*) if isGc else (("(uint64_t)" as u8* if uns else "(int64_t)" as u8*) if is64 else ("(uint32_t)" as u8* if uns else "(int32_t)" as u8*));
        this.w("  " as u8*); this.wVal(dst); this.w(" = (" as u8*);
        this.w(castStr); this.wVal(lv); this.wb(32); this.w(mirCmpOpStr(ex)); this.wb(32);
        this.w(castStr); this.wVal(rv); this.w(");\n" as u8*);
        return;
      }
      case MIR_OP_FCMP: {
        this.w("  " as u8*); this.wVal(dst); this.w(" = (" as u8*);
        this.wVal(fn.argPool[ast]); this.wb(32); this.w(mirCmpOpStr(ex)); this.wb(32);
        this.wVal(fn.argPool[ast + 1]); this.w(");\n" as u8*);
        return;
      }
      case MIR_OP_CAST: {
        let srcV = fn.argPool[ast];
        let srcTy = fn.valTy[srcV];
        this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*);
        if (mirIsVecC(mod, srcTy) && mirIsVecC(mod, ty)) {
          this.wVecArg(srcV, ty);
          this.w(";\n" as u8*);
        } else if (ex == CAST_BITCAST && mirIsF32C(mod, srcTy) && !mirIsF32C(mod, ty)) {
          this.w("(" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(")ms_f32_to_bits(" as u8*); this.wVal(srcV); this.w(");\n" as u8*);
        } else if (ex == CAST_BITCAST && mirIsF32C(mod, ty) && !mirIsF32C(mod, srcTy)) {
          this.w("ms_f32_from_bits((uint32_t)" as u8*); this.wVal(srcV); this.w(");\n" as u8*);
        } else if (ex == CAST_BITCAST && mirIsF64C(mod, srcTy) && mirIsI64C(mod, ty)) {
          this.w("(" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(")ms_f64_to_bits(" as u8*); this.wVal(srcV); this.w(");\n" as u8*);
        } else if (ex == CAST_BITCAST && mirIsF64C(mod, ty) && mirIsI64C(mod, srcTy)) {
          this.w("ms_f64_from_bits((uint64_t)" as u8*); this.wVal(srcV); this.w(");\n" as u8*);
        } else if (ex == CAST_FPTOUI && !mirIsI64C(mod, ty)) {
          this.w("(" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(")(uint32_t)" as u8*); this.wVal(srcV); this.w(";\n" as u8*);
        } else if (ex == CAST_FPTOUI && mirIsI64C(mod, ty)) {
          this.w("(" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(")(uint64_t)" as u8*); this.wVal(srcV); this.w(";\n" as u8*);
        } else if (ex == CAST_ZEXT) {
          this.w("(" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(")(" as u8*);
          let sz = mirByteSizeC(mod, srcTy);
          if (sz == 1) this.w("uint8_t" as u8*);
          else if (sz == 2) this.w("uint16_t" as u8*);
          else if (sz == 8) this.w("uint64_t" as u8*);
          else this.w("uint32_t" as u8*);
          this.w(")" as u8*); this.wVal(srcV); this.w(";\n" as u8*);
        } else {
          this.w("(" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(")" as u8*); this.wVal(srcV); this.w(";\n" as u8*);
        }
        return;
      }
        default: return;
      }
    }
  }

  private emitInstMemoryAndCall(fn: MirFunc, ii: i32, slotPromoted: i32*): void {
    let mod = this.mod;
    unsafe {
      let op = fn.instOp[ii] as i32;
      let ty = fn.instTy[ii];
      let dst = fn.instDstVal[ii];
      let ast = fn.instArgStart[ii];
      let ac = fn.instArgCount[ii] as i32;
      let ex = fn.instExtra[ii];
      let imm = fn.instImm64[ii];
      let isVol = instIsVolatile(fn.instFlags[ii] as i32);
      switch (op) {
      case MIR_OP_STACK_SLOT: {
        if (dst >= 0 && dst < fn.valCount && slotPromoted[dst] == 1) return;
        if (imm == (3 as i64)) {
          let sz = ex if ex > 0 else 8;
          let aligned = (sz + 7) & ~7;
          if (aligned < 8) aligned = 8;
          this.w("  if (__ms_saved_sp + " as u8*); this.wi(aligned);
          this.w("u <= __ms_sp_limit) { " as u8*); this.wVal(dst);
          this.w(" = MS_PTR_FROM_MEM(__ms_saved_sp); __ms_saved_sp += " as u8*); this.wi(aligned);
          this.w("u; } else { " as u8*); this.wVal(dst);
          this.w(" = MS_PTR_FROM_MEM(ms_bump_alloc_zero(" as u8*); this.wi(aligned); this.w("u)); }\n" as u8*);
          return;
        }
        this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*);
        if (imm == (2 as i64) || imm == (4 as i64)) {
          this.w("MS_PTR_FROM_MEM(ms_bump_alloc_zero(" as u8*); this.wi(ex if ex > 0 else 8); this.w("u));\n" as u8*);
        } else {
          let pTy = fn.valTy[dst];
          let eTy = mod.tyElem[pTy] if (pTy >= 0 && pTy < mod.tyCount && mod.tyKind[pTy] == MIR_TY_PTR) else TY_MIR_I32;
          let sz = ex if ex > 0 else mirByteSizeC(mod, eTy);
          this.w("MS_PTR_FROM_MEM(ms_stack_alloc_zero(" as u8*); this.wi(sz); this.w("u));\n" as u8*);
        }
        return;
      }
      case MIR_OP_STACK_LOAD: {
        let sv = fn.argPool[ast];
        if (sv >= 0 && sv < fn.valCount && slotPromoted[sv] == 1) {
          this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*); this.wSlot(sv); this.w(";\n" as u8*);
          return;
        }
        this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*);
        this.wCastedLoad(ty, sv, isVol);
        this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_STACK_STORE: {
        let sv = fn.argPool[ast];
        let vv = fn.argPool[ast + 1];
        if (sv >= 0 && sv < fn.valCount && slotPromoted[sv] == 1) {
          this.w("  " as u8*); this.wSlot(sv); this.w(" = " as u8*); this.wVal(vv); this.w(";\n" as u8*);
          return;
        }
        this.wCastedStore(fn.valTy[vv], sv, vv, isVol);
        return;
      }
      case MIR_OP_LOAD: {
        this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*);
        this.wCastedLoad(ty, fn.argPool[ast], isVol);
        this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_STORE: {
        let vv = fn.argPool[ast + 1];
        this.wCastedStore(fn.valTy[vv], fn.argPool[ast], vv, isVol);
        return;
      }
      case MIR_OP_FIELD_ADDR: {
        this.w("  " as u8*); this.wVal(dst); this.w(" = (ms_ptr_t)(" as u8*);
        this.wVal(fn.argPool[ast]); this.w(" + (ms_ptr_t)" as u8*); this.wi(ex); this.w("u);\n" as u8*);
        return;
      }
      case MIR_OP_INDEX_ADDR: {
        this.w("  " as u8*); this.wVal(dst); this.w(" = (ms_ptr_t)(" as u8*);
        this.wVal(fn.argPool[ast]); this.w(" + (ms_ptr_t)" as u8*);
        this.wVal(fn.argPool[ast + 1]); this.w(" * (ms_ptr_t)" as u8*); this.wi(ex); this.w("u);\n" as u8*);
        return;
      }
      case MIR_OP_GLOBAL_LOAD: {
        this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*); this.wGlob(ex); this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_GLOBAL_STORE: {
        this.w("  " as u8*); this.wGlob(ex); this.w(" = " as u8*); this.wVal(fn.argPool[ast]); this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_MEM_COPY: {
        this.w("  ms_mem_copy_raw(MS_ADDR(" as u8*);
        this.wVal(fn.argPool[ast]); this.w("), MS_ADDR(" as u8*);
        this.wVal(fn.argPool[ast + 1]); this.w("), (size_t)" as u8*);
        this.wVal(fn.argPool[ast + 2]); this.w(");\n" as u8*);
        return;
      }
      case MIR_OP_MEM_FILL: {
        this.w("  ms_mem_fill_raw(MS_ADDR(" as u8*);
        this.wVal(fn.argPool[ast]); this.w("), (uint8_t)" as u8*);
        this.wVal(fn.argPool[ast + 1]); this.w(", (size_t)" as u8*);
        this.wVal(fn.argPool[ast + 2]); this.w(");\n" as u8*);
        return;
      }
      case MIR_OP_MEM_ZEROIZE: {
        this.w("  ms_mem_zeroize_raw(MS_ADDR(" as u8*);
        this.wVal(fn.argPool[ast]); this.w("), (size_t)" as u8*);
        this.wVal(fn.argPool[ast + 1]); this.w(");\n" as u8*);
        return;
      }
      case MIR_OP_MEM_GROW: {
        this.w("  " as u8*); this.wVal(dst); this.w(" = ms_mem_grow(" as u8*);
        this.wVal(fn.argPool[ast]); this.w(");\n" as u8*);
        return;
      }
      case MIR_OP_CALL: {
        let cf = mod.getFunc(ex);
        if (cf.linkage == LINK_IMPORT && (cf.fnFlags & FN_FLAG_VARIADIC) != 0) {
          this.w("  " as u8*);
          if (ty != TY_MIR_VOID && mod.tyKind[ty] != MIR_TY_VOID) {
            this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(")" as u8*);
          }
          let sPtr = cf.impSymPtr if cf.impSymLen > 0 else cf.namePtr;
          let sLen = cf.impSymLen if cf.impSymLen > 0 else cf.nameLen;
          this.out.writeBytes(sPtr as u8*, sLen as isize);
          this.wb(40);
          for (let k = 0; k < ac; k += 1) {
            if (k > 0) this.w(", " as u8*);
            let av = fn.argPool[ast + k];
            let aTy = fn.valTy[av];
            if (aTy >= 0 && aTy < mod.tyCount && mod.tyKind[aTy] == MIR_TY_PTR) {
              this.w("(" as u8*); this.wVal(av);
              this.w(" ? (void *)MS_ADDR(" as u8*); this.wVal(av);
              this.w(") : NULL)" as u8*);
            } else {
              this.wVal(av);
            }
          }
          this.w(");\n" as u8*);
          return;
        }
        this.w("  " as u8*);
        if (ty != TY_MIR_VOID && mod.tyKind[ty] != MIR_TY_VOID) {
          this.wVal(dst); this.w(" = " as u8*);
        }
        this.wFn(ex); this.wb(40);
        for (let k = 0; k < ac; k += 1) {
          if (k > 0) this.w(", " as u8*);
          this.wVal(fn.argPool[ast + k]);
        }
        this.w(");\n" as u8*);
        return;
      }
      case MIR_OP_CALL_INDIRECT: {
        let fnIdxV = fn.argPool[ast];
        this.w("  { uint32_t __fi = (uint32_t)" as u8*); this.wVal(fnIdxV);
        this.w("; if (MS_UNLIKELY(__fi >= MS_FN_TABLE_LEN || __ms_fn_table[__fi] == NULL)) __ms_trap(); " as u8*);
        if (ty != TY_MIR_VOID && mod.tyKind[ty] != MIR_TY_VOID) {
          this.wVal(dst); this.w(" = " as u8*);
        }
        this.w("((" as u8*);
        this.w(mirCTypeStr(mod, ty));
        this.w(" (*)(" as u8*);
        if (ac <= 1) {
          this.w("void" as u8*);
        } else {
          for (let k = 1; k < ac; k += 1) {
            if (k > 1) this.w(", " as u8*);
            this.w(mirCTypeStr(mod, fn.valTy[fn.argPool[ast + k]]));
          }
        }
        this.w("))__ms_fn_table[__fi])(" as u8*);
        for (let k = 1; k < ac; k += 1) {
          if (k > 1) this.w(", " as u8*);
          this.wVal(fn.argPool[ast + k]);
        }
        this.w("); }\n" as u8*);
        return;
      }
      case MIR_OP_ATOMIC_LOAD: {
        let ptrV = fn.argPool[ast];
        let elemTy = mirAtomicElemTy(mod, fn, ptrV, ty);
        let ct = mirCTypeStr(mod, elemTy);
        let moStr = mirMemOrderCStr(instMemOrder(fn.instFlags[ii] as i32));
        this.w("  " as u8*); this.wVal(dst); this.w(" = (" as u8*);
        this.w(mirCTypeStr(mod, ty)); this.w(")MS_ATOMIC_LOAD(" as u8*);
        this.w(ct); this.w(", (ms_ptr_t)" as u8*);
        this.wVal(ptrV); this.w(", " as u8*); this.w(moStr); this.w(");\n" as u8*);
        return;
      }
      case MIR_OP_ATOMIC_STORE: {
        let ptrV = fn.argPool[ast];
        let vv = fn.argPool[ast + 1];
        let elemTy = mirAtomicElemTy(mod, fn, ptrV, fn.valTy[vv]);
        let ct = mirCTypeStr(mod, elemTy);
        let moStr = mirMemOrderCStr(instMemOrder(fn.instFlags[ii] as i32));
        this.w("  MS_ATOMIC_STORE(" as u8*);
        this.w(ct); this.w(", (ms_ptr_t)" as u8*);
        this.wVal(ptrV); this.w(", " as u8*); this.wVal(vv); this.w(", " as u8*); this.w(moStr); this.w(");\n" as u8*);
        return;
      }
      case MIR_OP_ATOMIC_CAS: {
        let ptrV = fn.argPool[ast];
        let elemTy = mirAtomicElemTy(mod, fn, ptrV, ty);
        let ct = mirCTypeStr(mod, elemTy);
        let ifl = fn.instFlags[ii] as i32;
        let isWeak = instIsAtomicWeak(ifl);
        let succMo = instMemOrder(ifl);
        let failMo = mirClampFailOrder(ex - 1) if ex > 0 else mirClampFailOrder(succMo);
        let succStr = mirMemOrderCStr(succMo);
        let failStr = mirMemOrderCStr(failMo);
        this.w("  { " as u8*); this.w(ct); this.w(" __ex = (" as u8*); this.w(ct); this.w(")" as u8*); this.wVal(fn.argPool[ast + 1]);
        this.w("; __atomic_compare_exchange_n((" as u8*); this.w(ct);
        this.w(" *)(MS_ADDR(" as u8*); this.wVal(ptrV);
        this.w(")), &__ex, (" as u8*); this.w(ct); this.w(")" as u8*); this.wVal(fn.argPool[ast + 2]);
        this.w(", true, " as u8* if isWeak else ", false, " as u8*);
        this.w(succStr); this.w(", " as u8*); this.w(failStr); this.w("); " as u8*);
        this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(")__ex; }\n" as u8*);
        return;
      }
      case MIR_OP_ATOMIC_RMW: {
        let ptrV = fn.argPool[ast];
        let elemTy = mirAtomicElemTy(mod, fn, ptrV, ty);
        let ct = mirCTypeStr(mod, elemTy);
        let rmwMo = instMemOrder(fn.instFlags[ii] as i32);
        let moStr = mirMemOrderCStr(rmwMo);
        if (ex == BUILTIN_ATOMIC_MIN || ex == BUILTIN_ATOMIC_MAX) {
          let failStr = mirMemOrderCStr(mirClampFailOrder(rmwMo));
          let cmp = (" > " as u8*) if ex == BUILTIN_ATOMIC_MAX else (" < " as u8*);
          this.w("  { " as u8*); this.w(ct); this.w(" *__ap = (" as u8*); this.w(ct);
          this.w(" *)(MS_ADDR(" as u8*); this.wVal(ptrV);
          this.w(")); " as u8*); this.w(ct); this.w(" __av = (" as u8*); this.w(ct); this.w(")" as u8*); this.wVal(fn.argPool[ast + 1]);
          this.w("; " as u8*); this.w(ct); this.w(" __ov = __atomic_load_n(__ap, __ATOMIC_RELAXED);\n" as u8*);
          this.w("    while (1) { " as u8*); this.w(ct); this.w(" __nv = (__av" as u8*);
          this.w(cmp); this.w("__ov) ? __av : __ov; if (__atomic_compare_exchange_n(__ap, &__ov, __nv, true, " as u8*);
          this.w(moStr); this.w(", " as u8*); this.w(failStr); this.w(")) break; } " as u8*);
          this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(")__ov; }\n" as u8*);
          return;
        }
        this.w("  " as u8*); this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(")" as u8*);
        if (ex == BUILTIN_ATOMIC_SUB) this.w("MS_ATOMIC_SUB(" as u8*);
        else if (ex == BUILTIN_ATOMIC_AND) this.w("MS_ATOMIC_AND(" as u8*);
        else if (ex == BUILTIN_ATOMIC_OR) this.w("MS_ATOMIC_OR(" as u8*);
        else if (ex == BUILTIN_ATOMIC_XOR) this.w("MS_ATOMIC_XOR(" as u8*);
        else if (ex == BUILTIN_ATOMIC_XCHG) this.w("MS_ATOMIC_XCHG(" as u8*);
        else this.w("MS_ATOMIC_ADD(" as u8*);
        this.w(ct); this.w(", (ms_ptr_t)" as u8*);
        this.wVal(ptrV); this.w(", " as u8*); this.wVal(fn.argPool[ast + 1]);
        this.w(", " as u8*); this.w(moStr);
        this.w(");\n" as u8*);
        return;
      }
      case MIR_OP_FENCE: {
        let moStr = mirMemOrderCStr(instMemOrder(fn.instFlags[ii] as i32));
        this.w("  __atomic_thread_fence(" as u8*); this.w(moStr); this.w(");\n" as u8*);
        return;
      }
      case MIR_OP_BARRIER: {
        return;
      }
      case MIR_OP_GC_NEW: {
        if (isNativeGcMode() && dst >= 0) {
          let sz = mod.structSize[ex] if (ex >= 0 && ex < mod.structCount && mod.structSize[ex] > 0) else 8;
          let typeId = this.getGcDescIdx(ex);
          this.w("  " as u8*); this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty));
          this.w(")(uintptr_t)__ms_gc_alloc((size_t)" as u8*); this.wi(sz); this.w("u, (uint16_t)" as u8*); this.wi(typeId); this.w("u);\n" as u8*);
          if (ac > 0 && ex >= 0 && ex < mod.structCount) {
            let fStart = mod.structFieldStart[ex];
            let fCount = mod.structFieldCount[ex];
            for (let k = 0; k < ac && k < fCount; k += 1) {
              let fi = fStart + k;
              let fOff = mod.fieldOffset[fi];
              let fTy = mod.fieldTy[fi];
              let fct = mirCTypeStr(mod, fTy);
              this.w("  *((" as u8*); this.w(fct); this.w(" *)((uint8_t *)(uintptr_t)" as u8*);
              this.wVal(dst); this.w(" + " as u8*); this.wi(fOff); this.w("u)) = (" as u8*);
              this.w(fct); this.w(")" as u8*); this.wVal(fn.argPool[ast + k]); this.w(";\n" as u8*);
            }
          }
        }
        return;
      }
      case MIR_OP_GC_GET: {
        if (isNativeGcMode() && dst >= 0 && ac >= 1) {
          let objV = fn.argPool[ast];
          let objTy = fn.valTy[objV];
          let sIdx = mod.tyExtraStart[objTy] if (objTy >= 0 && objTy < mod.tyCount && mod.tyKind[objTy] == MIR_TY_GCREF) else -1;
          let fOff = 0;
          if (sIdx >= 0 && sIdx < mod.structCount) {
            let fi = mod.structFieldStart[sIdx] + ex;
            if (fi >= 0 && fi < mod.fieldCount) fOff = mod.fieldOffset[fi];
          }
          let fct = mirCTypeStr(mod, ty);
          this.w("  " as u8*); this.wVal(dst); this.w(" = *((" as u8*); this.w(fct);
          this.w(" *)((uint8_t *)(uintptr_t)" as u8*); this.wVal(objV);
          this.w(" + " as u8*); this.wi(fOff); this.w("u));\n" as u8*);
        }
        return;
      }
      case MIR_OP_GC_SET: {
        if (isNativeGcMode() && ac >= 2) {
          let objV = fn.argPool[ast];
          let valV = fn.argPool[ast + 1];
          let objTy = fn.valTy[objV];
          let sIdx = mod.tyExtraStart[objTy] if (objTy >= 0 && objTy < mod.tyCount && mod.tyKind[objTy] == MIR_TY_GCREF) else -1;
          let fOff = 0;
          if (sIdx >= 0 && sIdx < mod.structCount) {
            let fi = mod.structFieldStart[sIdx] + ex;
            if (fi >= 0 && fi < mod.fieldCount) fOff = mod.fieldOffset[fi];
          }
          let fct = mirCTypeStr(mod, fn.valTy[valV]);
          this.w("  *((" as u8*); this.w(fct); this.w(" *)((uint8_t *)(uintptr_t)" as u8*);
          this.wVal(objV); this.w(" + " as u8*); this.wi(fOff); this.w("u)) = (" as u8*);
          this.w(fct); this.w(")" as u8*); this.wVal(valV); this.w(";\n" as u8*);
        }
        return;
      }
      case MIR_OP_SUBGROUP_OP: {
        if (dst >= 0 && ty != TY_MIR_VOID && mod.tyKind[ty] != MIR_TY_VOID) {
          this.w("  " as u8*);
          this.wVal(dst);
          this.w(" = " as u8*);
          if (ex == SG_BALLOT) {
            this.w("((" as u8*);
            if (ac >= 1) this.wVal(fn.argPool[ast]); else this.w("0" as u8*);
            this.w(") != 0 ? 1 : 0);\n" as u8*);
          } else if (ac >= 1) {
            this.wVal(fn.argPool[ast]);
            this.w(";\n" as u8*);
          } else {
            this.w(mirCZeroExpr(mod, ty));
            this.w(";\n" as u8*);
          }
        }
        return;
      }
        default: return;
      }
    }
  }


  private vecLaneCount(ty: i32): i32 {
    if (ty == TY_MIR_I8X16) return 16;
    if (ty == TY_MIR_I16X8 || ty == TY_MIR_F32X8 || ty == TY_MIR_I32X8) return 8;
    if (ty == TY_MIR_F64X2 || ty == TY_MIR_I64X2) return 2;
    if (ty == TY_MIR_F64X4 || ty == TY_MIR_I64X4) return 4;
    return 4;
  }

  private vecScalarCStr(ty: i32): u8* {
    if (ty == TY_MIR_F64X2 || ty == TY_MIR_F64X4) return "double" as u8*;
    if (ty == TY_MIR_F32X4 || ty == TY_MIR_F32X8) return "float" as u8*;
    if (ty == TY_MIR_I8X16) return "int8_t" as u8*;
    if (ty == TY_MIR_I16X8) return "int16_t" as u8*;
    if (ty == TY_MIR_I64X2 || ty == TY_MIR_I64X4) return "int64_t" as u8*;
    if (ty == TY_MIR_U32X4) return "uint32_t" as u8*;
    return "int32_t" as u8*;
  }

  private emitVecOp(fn: MirFunc, sub: i32, ty: i32, dst: i32, ast: i32, ac: i32, imm: i64): void {
    let mod = this.mod;
    unsafe { let hasDst = dst >= 0 && ty != TY_MIR_VOID && mod.tyKind[ty] != MIR_TY_VOID;
    if ((sub == VEC_LOAD_128 || sub == VEC_LOAD_256) && ac >= 1 && hasDst) {
      let fnName = "ms_load_v128_as_v128" as u8*;
      if (ty == TY_MIR_F32X4) fnName = "ms_load_v128_as_f32x4" as u8*;
      else if (ty == TY_MIR_F64X2) fnName = "ms_load_v128_as_f64x2" as u8*;
      else if (ty == TY_MIR_I32X4) fnName = "ms_load_v128_as_i32x4" as u8*;
      else if (ty == TY_MIR_U32X4) fnName = "ms_load_v128_as_u32x4" as u8*;
      else if (ty == TY_MIR_I8X16) fnName = "ms_load_v128_as_i8x16" as u8*;
      else if (ty == TY_MIR_I16X8) fnName = "ms_load_v128_as_i16x8" as u8*;
      else if (ty == TY_MIR_I64X2) fnName = "ms_load_v128_as_i64x2" as u8*;
      else if (ty == TY_MIR_F32X8) fnName = "ms_load_v256_as_f32x8" as u8*;
      else if (ty == TY_MIR_F64X4) fnName = "ms_load_v256_as_f64x4" as u8*;
      else if (ty == TY_MIR_I32X8) fnName = "ms_load_v256_as_i32x8" as u8*;
      else if (ty == TY_MIR_I64X4) fnName = "ms_load_v256_as_i64x4" as u8*;
      this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*); this.w(fnName);
      this.w("((ms_ptr_t)" as u8*); this.wVal(fn.argPool[ast]); this.w(");\n" as u8*);
      return;
    }
    if ((sub == VEC_STORE_128 || sub == VEC_STORE_256) && ac >= 2) {
      let valV = fn.argPool[ast + 1];
      let stFn = "  ms_store_v256_raw((ms_ptr_t)" as u8* if (sub == VEC_STORE_256 || mirVecTyIs256(fn.valTy[valV])) else "  ms_store_v128_raw((ms_ptr_t)" as u8*;
      this.w(stFn); this.wVal(fn.argPool[ast]);
      this.w(", &" as u8*); this.wVal(valV); this.w(");\n" as u8*);
      return;
    }
    if (sub == VEC_SPLAT && ac >= 1 && hasDst) {
      let spName = "ms_i32x4_splat" as u8*;
      if (ty == TY_MIR_F32X4) spName = "ms_f32x4_splat" as u8*;
      else if (ty == TY_MIR_F64X2) spName = "ms_f64x2_splat" as u8*;
      else if (ty == TY_MIR_U32X4) spName = "ms_u32x4_splat" as u8*;
      else if (ty == TY_MIR_I8X16) spName = "ms_i8x16_splat" as u8*;
      else if (ty == TY_MIR_I16X8) spName = "ms_i16x8_splat" as u8*;
      else if (ty == TY_MIR_I64X2) spName = "ms_i64x2_splat" as u8*;
      else if (ty == TY_MIR_F32X8) spName = "ms_f32x8_splat" as u8*;
      else if (ty == TY_MIR_F64X4) spName = "ms_f64x4_splat" as u8*;
      else if (ty == TY_MIR_I32X8) spName = "ms_i32x8_splat" as u8*;
      else if (ty == TY_MIR_I64X4) spName = "ms_i64x4_splat" as u8*;
      this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*); this.w(spName);
      this.w("(" as u8*); this.wVal(fn.argPool[ast]); this.w(");\n" as u8*);
      return;
    }
    if ((sub == VEC_AND || sub == VEC_OR || sub == VEC_XOR) && ac >= 2 && hasDst) {
      if (ty == TY_MIR_I64X4) {
        let bwFn = "ms_i64x4_and(" as u8* if sub == VEC_AND else ("ms_i64x4_or(" as u8* if sub == VEC_OR else "ms_i64x4_xor(" as u8*);
        this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*); this.w(bwFn);
        this.wVal(fn.argPool[ast]); this.w(", " as u8*); this.wVal(fn.argPool[ast + 1]); this.w(");\n" as u8*);
        return;
      }
      let uvTy = "ms_u32x8" as u8* if mirVecTyIs256(ty) else "ms_u32x4" as u8*;
      let opCh = " & " as u8* if sub == VEC_AND else (" | " as u8* if sub == VEC_OR else " ^ " as u8*);
      this.w("  { " as u8*); this.w(uvTy); this.w(" __a, __b, __r; __builtin_memcpy(&__a, &" as u8*);
      this.wVal(fn.argPool[ast]); this.w(", sizeof(__a)); __builtin_memcpy(&__b, &" as u8*);
      this.wVal(fn.argPool[ast + 1]); this.w(", sizeof(__b)); __r = __a" as u8*); this.w(opCh);
      this.w("__b; __builtin_memcpy(&" as u8*); this.wVal(dst); this.w(", &__r, sizeof(__r)); }\n" as u8*);
      return;
    }
    if ((sub == VEC_ADD || sub == VEC_SUB || sub == VEC_MUL || sub == VEC_DIV || sub == VEC_MIN || sub == VEC_MAX) && ac >= 2 && hasDst) {
      let wFn = "" as u8*;
      if (sub == VEC_MIN || sub == VEC_MAX) {
        let isMax = sub == VEC_MAX;
        if (ty == TY_MIR_F32X4) wFn = "ms_f32x4_max(" as u8* if isMax else "ms_f32x4_min(" as u8*;
        else if (ty == TY_MIR_F64X2) wFn = "ms_f64x2_max(" as u8* if isMax else "ms_f64x2_min(" as u8*;
        else if (ty == TY_MIR_F32X8) wFn = "ms_f32x8_max(" as u8* if isMax else "ms_f32x8_min(" as u8*;
        else if (ty == TY_MIR_F64X4) wFn = "ms_f64x4_max(" as u8* if isMax else "ms_f64x4_min(" as u8*;
        else if (ty == TY_MIR_I32X4) wFn = "ms_i32x4_max_s(" as u8* if isMax else "ms_i32x4_min_s(" as u8*;
        else if (ty == TY_MIR_I32X8) wFn = "ms_i32x8_max_s(" as u8* if isMax else "ms_i32x8_min_s(" as u8*;
        else if (ty == TY_MIR_U32X4) wFn = "ms_u32x4_max(" as u8* if isMax else "ms_u32x4_min(" as u8*;
        else if (ty == TY_MIR_I8X16) wFn = "ms_i8x16_max_s(" as u8* if isMax else "ms_i8x16_min_s(" as u8*;
        else if (ty == TY_MIR_I16X8) wFn = "ms_i16x8_max_s(" as u8* if isMax else "ms_i16x8_min_s(" as u8*;
        else if (ty == TY_MIR_I64X2) wFn = "ms_i64x2_max_s(" as u8* if isMax else "ms_i64x2_min_s(" as u8*;
        else if (ty == TY_MIR_I64X4) wFn = "ms_i64x4_max_s(" as u8* if isMax else "ms_i64x4_min_s(" as u8*;
      } else if (sub == VEC_ADD || sub == VEC_SUB || sub == VEC_MUL) {
        if (ty == TY_MIR_I32X4) wFn = "ms_i32x4_add(" as u8* if sub == VEC_ADD else ("ms_i32x4_sub(" as u8* if sub == VEC_SUB else "ms_i32x4_mul(" as u8*);
        else if (ty == TY_MIR_I32X8) wFn = "ms_i32x8_add(" as u8* if sub == VEC_ADD else ("ms_i32x8_sub(" as u8* if sub == VEC_SUB else "ms_i32x8_mul(" as u8*);
        else if (ty == TY_MIR_I8X16) wFn = "ms_i8x16_add(" as u8* if sub == VEC_ADD else ("ms_i8x16_sub(" as u8* if sub == VEC_SUB else "ms_i8x16_mul(" as u8*);
        else if (ty == TY_MIR_I16X8) wFn = "ms_i16x8_add(" as u8* if sub == VEC_ADD else ("ms_i16x8_sub(" as u8* if sub == VEC_SUB else "ms_i16x8_mul(" as u8*);
        else if (ty == TY_MIR_I64X2) wFn = "ms_i64x2_add(" as u8* if sub == VEC_ADD else ("ms_i64x2_sub(" as u8* if sub == VEC_SUB else "ms_i64x2_mul(" as u8*);
        else if (ty == TY_MIR_I64X4) wFn = "ms_i64x4_add(" as u8* if sub == VEC_ADD else ("ms_i64x4_sub(" as u8* if sub == VEC_SUB else "ms_i64x4_mul(" as u8*);
      }
      if (wFn[0] != 0u8) {
        this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*); this.w(wFn);
        this.wVal(fn.argPool[ast]); this.w(", " as u8*); this.wVal(fn.argPool[ast + 1]); this.w(");\n" as u8*);
        return;
      }
      let opS = " + " as u8* if sub == VEC_ADD else (
        " - " as u8* if sub == VEC_SUB else (" * " as u8* if sub == VEC_MUL else " / " as u8*)
      );
      this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*);
      this.wVal(fn.argPool[ast]); this.w(opS); this.wVal(fn.argPool[ast + 1]); this.w(";\n" as u8*);
      return;
    }
    if (sub == VEC_FMA && ac >= 3 && hasDst) {
      let fmaFn = "ms_f32x4_fma(" as u8*;
      if (ty == TY_MIR_F64X2) fmaFn = "ms_f64x2_fma(" as u8*;
      else if (ty == TY_MIR_F32X8) fmaFn = "ms_f32x8_fma(" as u8*;
      else if (ty == TY_MIR_F64X4) fmaFn = "ms_f64x4_fma(" as u8*;
      this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*); this.w(fmaFn);
      this.wVal(fn.argPool[ast]); this.w(", " as u8*);
      this.wVal(fn.argPool[ast + 1]); this.w(", " as u8*);
      this.wVal(fn.argPool[ast + 2]); this.w(");\n" as u8*);
      return;
    }
    if (sub >= VEC_CMP_LT && sub <= VEC_CMP_NE && ac >= 2 && hasDst) {
      let aV = fn.argPool[ast];
      let bV = fn.argPool[ast + 1];
      let vTy = fn.valTy[aV];
      let lanes = this.vecLaneCount(vTy);
      let is64 = vTy == TY_MIR_F64X2 || vTy == TY_MIR_F64X4 || vTy == TY_MIR_I64X2 || vTy == TY_MIR_I64X4;
      let is16 = vTy == TY_MIR_I16X8;
      let is8 = vTy == TY_MIR_I8X16;
      let uType = "uint64_t" as u8* if is64 else ("uint16_t" as u8* if is16 else ("uint8_t" as u8* if is8 else "uint32_t" as u8*));
      let onesLit = "UINT64_MAX" as u8* if is64 else ("UINT16_MAX" as u8* if is16 else ("UINT8_MAX" as u8* if is8 else "UINT32_MAX" as u8*));
      let cmpOp = "<" as u8* if sub == VEC_CMP_LT else (
        "<=" as u8* if sub == VEC_CMP_LE else (
          ">" as u8* if sub == VEC_CMP_GT else (
            ">=" as u8* if sub == VEC_CMP_GE else ("==" as u8* if sub == VEC_CMP_EQ else "!=" as u8*)
          )
        )
      );
      this.w("  { " as u8*); this.w(uType); this.w(" __m[" as u8*); this.wi(lanes);
      this.w("]; for (int __i=0;__i<" as u8*); this.wi(lanes);
      this.w(";__i++) __m[__i] = (" as u8*); this.wVal(aV); this.w("[__i] " as u8*); this.w(cmpOp);
      this.w(" " as u8*); this.wVal(bV); this.w("[__i]) ? " as u8*); this.w(onesLit);
      this.w(" : 0; __builtin_memcpy(&" as u8*); this.wVal(dst); this.w(", __m, sizeof(__m)); }\n" as u8*);
      return;
    }
    if (sub == VEC_SELECT && ac >= 3 && hasDst) {
      let uvTy = "ms_u32x8" as u8* if mirVecTyIs256(ty) else "ms_u32x4" as u8*;
      this.w("  { " as u8*); this.w(uvTy); this.w(" __m, __a, __b, __r; __builtin_memcpy(&__m, &" as u8*);
      this.wVal(fn.argPool[ast]); this.w(", sizeof(__m)); __builtin_memcpy(&__a, &" as u8*);
      this.wVal(fn.argPool[ast + 1]); this.w(", sizeof(__a)); __builtin_memcpy(&__b, &" as u8*);
      this.wVal(fn.argPool[ast + 2]); this.w(", sizeof(__b)); __r = (__a & __m) | (__b & ~__m); __builtin_memcpy(&" as u8*);
      this.wVal(dst); this.w(", &__r, sizeof(__r)); }\n" as u8*);
      return;
    }
    if ((sub == VEC_HADD || sub == VEC_HMIN || sub == VEC_HMAX) && ac >= 1 && hasDst) {
      let srcV = fn.argPool[ast];
      let vTy = fn.valTy[srcV];
      let lanes = this.vecLaneCount(vTy);
      let sType = this.vecScalarCStr(vTy);
      if (sub == VEC_HADD) {
        if (vTy == TY_MIR_I64X4) {
          this.w("  " as u8*); this.wVal(dst); this.w(" = ms_i64x4_hadd(" as u8*);
          this.wVal(srcV); this.w(");\n" as u8*);
        } else if (vTy == TY_MIR_I32X4 || vTy == TY_MIR_I32X8 || vTy == TY_MIR_I8X16 || vTy == TY_MIR_I16X8 || vTy == TY_MIR_I64X2) {
          let uT = "uint64_t" as u8* if vTy == TY_MIR_I64X2 else ("uint16_t" as u8* if vTy == TY_MIR_I16X8 else ("uint8_t" as u8* if vTy == TY_MIR_I8X16 else "uint32_t" as u8*));
          this.w("  { " as u8*); this.w(uT); this.w(" __acc = 0; for (int __i=0;__i<" as u8*);
          this.wi(lanes); this.w(";__i++) __acc = (" as u8*); this.w(uT); this.w(")(__acc + (" as u8*);
          this.w(uT); this.w(")" as u8*); this.wVal(srcV); this.w("[__i]); " as u8*);
          this.wVal(dst); this.w(" = (" as u8*); this.w(sType); this.w(")__acc; }\n" as u8*);
        } else {
          this.w("  { " as u8*); this.w(sType); this.w(" __acc = " as u8*); this.wVal(srcV);
          this.w("[0]; for (int __i=1;__i<" as u8*); this.wi(lanes); this.w(";__i++) __acc += " as u8*);
          this.wVal(srcV); this.w("[__i]; " as u8*); this.wVal(dst); this.w(" = __acc; }\n" as u8*);
        }
      } else {
        let isMax = sub == VEC_HMAX;
        if (vTy == TY_MIR_F32X4 || vTy == TY_MIR_F32X8) {
          let fnM = "ms_f32_max(" as u8* if isMax else "ms_f32_min(" as u8*;
          this.w("  { float __acc = " as u8*); this.wVal(srcV); this.w("[0]; for (int __i=1;__i<" as u8*);
          this.wi(lanes); this.w(";__i++) __acc = " as u8*); this.w(fnM); this.w("__acc, " as u8*);
          this.wVal(srcV); this.w("[__i]); " as u8*); this.wVal(dst); this.w(" = __acc; }\n" as u8*);
        } else if (vTy == TY_MIR_F64X2 || vTy == TY_MIR_F64X4) {
          let fnM = "ms_f64_max(" as u8* if isMax else "ms_f64_min(" as u8*;
          this.w("  { double __acc = " as u8*); this.wVal(srcV); this.w("[0]; for (int __i=1;__i<" as u8*);
          this.wi(lanes); this.w(";__i++) __acc = " as u8*); this.w(fnM); this.w("__acc, " as u8*);
          this.wVal(srcV); this.w("[__i]); " as u8*); this.wVal(dst); this.w(" = __acc; }\n" as u8*);
        } else {
          let cmpC = " > " as u8* if isMax else " < " as u8*;
          this.w("  { " as u8*); this.w(sType); this.w(" __acc = " as u8*); this.wVal(srcV);
          this.w("[0]; for (int __i=1;__i<" as u8*); this.wi(lanes); this.w(";__i++) if (" as u8*);
          this.wVal(srcV); this.w("[__i]" as u8*); this.w(cmpC); this.w("__acc) __acc = " as u8*);
          this.wVal(srcV); this.w("[__i]; " as u8*); this.wVal(dst); this.w(" = __acc; }\n" as u8*);
        }
      }
      return;
    }
    if (sub == VEC_EXTRACT && ac >= 1 && hasDst) {
      let srcV = fn.argPool[ast];
      let vTy = fn.valTy[srcV];
      let lanes = this.vecLaneCount(vTy);
      let lane = (imm as i32) & (lanes - 1);
      this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*);
      this.wVal(srcV); this.w("[" as u8*); this.wi(lane); this.w("];\n" as u8*);
      return;
    }
    if (sub == VEC_MASKED_LOAD && ac >= 2 && hasDst) {
      let lanes = this.vecLaneCount(ty);
      let sType = this.vecScalarCStr(ty);
      this.w("  { " as u8*); this.w(mirCTypeStr(mod, ty)); this.w(" __ml = {0}; " as u8*);
      this.w("for (int __l = 0; __l < " as u8*); this.wi(lanes);
      this.w("; __l++) { if (" as u8*); this.wVal(fn.argPool[ast + 1]);
      this.w(" > __l) { " as u8*); this.w(sType);
      this.w(" __e = 0; ms_mem_copy_raw(&__e, __ms_mem + (uint32_t)" as u8*);
      this.wVal(fn.argPool[ast]); this.w(" + (uint32_t)__l * sizeof(" as u8*); this.w(sType);
      this.w("), sizeof(" as u8*); this.w(sType); this.w(")); __ml[__l] = __e; } } " as u8*);
      this.wVal(dst); this.w(" = __ml; }\n" as u8*);
      return;
    }
    if (sub == VEC_MASKED_STORE && ac >= 3) {
      let vTy = fn.valTy[fn.argPool[ast + 1]];
      let lanes = this.vecLaneCount(vTy);
      let sType = this.vecScalarCStr(vTy);
      this.w("  for (int __l = 0; __l < " as u8*); this.wi(lanes);
      this.w("; __l++) { if (" as u8*); this.wVal(fn.argPool[ast + 2]);
      this.w(" > __l) { " as u8*); this.w(sType); this.w(" __e = " as u8*);
      this.wVal(fn.argPool[ast + 1]); this.w("[__l]; ms_mem_copy_raw(__ms_mem + (uint32_t)" as u8*);
      this.wVal(fn.argPool[ast]); this.w(" + (uint32_t)__l * sizeof(" as u8*); this.w(sType);
      this.w("), &__e, sizeof(" as u8*); this.w(sType); this.w(")); } }\n" as u8*);
      return;
    }
    if ((sub == VEC_SEXT || sub == VEC_ZEXT) && ac >= 1 && hasDst) {
      let srcV = fn.argPool[ast];
      let srcTy = fn.valTy[srcV];
      if (ty == TY_MIR_I64X4 && (srcTy == TY_MIR_I32X4 || srcTy == TY_MIR_U32X4)) {
        this.w("  " as u8*); this.wVal(dst);
        this.w(" = ms_i32x4_sext_i64x4(" as u8* if sub == VEC_SEXT else " = ms_i32x4_zext_i64x4(" as u8*);
        if (srcTy == TY_MIR_U32X4) {
          this.w("MS_VBITCAST(ms_i32x4, " as u8*); this.wVal(srcV); this.w("));\n" as u8*);
        } else {
          this.wVal(srcV); this.w(");\n" as u8*);
        }
        return;
      }
    }
    if (hasDst) {
      this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*); this.w(mirCZeroExpr(mod, ty)); this.w(";\n" as u8*);
    } }
  }

  private emitAsmConstraint(namePtr: usize, nameLen: i32): u8* {
    if (nameLen == 3) {
      if (bytesSliceEqual(namePtr, 3, "eax" as usize, 3) || bytesSliceEqual(namePtr, 3, "rax" as usize, 3)) return "a" as u8*;
      if (bytesSliceEqual(namePtr, 3, "ebx" as usize, 3) || bytesSliceEqual(namePtr, 3, "rbx" as usize, 3)) return "b" as u8*;
      if (bytesSliceEqual(namePtr, 3, "ecx" as usize, 3) || bytesSliceEqual(namePtr, 3, "rcx" as usize, 3)) return "c" as u8*;
      if (bytesSliceEqual(namePtr, 3, "edx" as usize, 3) || bytesSliceEqual(namePtr, 3, "rdx" as usize, 3)) return "d" as u8*;
      if (bytesSliceEqual(namePtr, 3, "esi" as usize, 3) || bytesSliceEqual(namePtr, 3, "rsi" as usize, 3)) return "S" as u8*;
      if (bytesSliceEqual(namePtr, 3, "edi" as usize, 3) || bytesSliceEqual(namePtr, 3, "rdi" as usize, 3)) return "D" as u8*;
    }
    return "r" as u8*;
  }

  private emitInlineAsm(fn: MirFunc, asmId: i32, ast: i32, ac: i32): void {
    let mod = this.mod;
    if (asmId < 0 || asmId >= mod.asmCount) return;
    unsafe {
      let tplPtr = mod.asmTplPtr[asmId] as u8*;
      let tplLen = mod.asmTplLen[asmId];
      let opStart = mod.asmOpStart[asmId];
      let opCount = mod.asmOpCount[asmId];
      this.w("  {\n" as u8*);
      for (let k = 0; k < opCount && k < ac; k += 1) {
        let ok = mod.asmOpKind[opStart + k] as i32;
        if (ok == 2) {
          this.w("    uint64_t __ao_" as u8*); this.wi(k); this.w(" = 0;\n" as u8*);
        } else if (ok == 3) {
          this.w("    uint64_t __ao_" as u8*); this.wi(k);
          this.w(" = (uint64_t)ms_load_i64((ms_ptr_t)" as u8*); this.wVal(fn.argPool[ast + k]); this.w(");\n" as u8*);
        }
      }
      this.w("    __asm__ volatile(\"" as u8*);
      let i = 0;
      while (i < tplLen) {
        let c = tplPtr[i] as i32;
        if (c == 36 && i + 1 < tplLen) {
          let nc = tplPtr[i + 1] as i32;
          let isStart = (nc >= 65 && nc <= 90) || (nc >= 97 && nc <= 122) || nc == 95;
          if (isStart) {
            this.w("%[" as u8*);
            i += 1;
            while (i < tplLen) {
              let ic = tplPtr[i] as i32;
              let isId = (ic >= 65 && ic <= 90) || (ic >= 97 && ic <= 122) || (ic >= 48 && ic <= 57) || ic == 95;
              if (!isId) break;
              this.wb(ic);
              i += 1;
            }
            this.wb(93); // ]
            continue;
          }
        }
        if (c == 34) { this.w("\\\"" as u8*); }
        else if (c == 92) { this.w("\\\\" as u8*); }
        else if (c == 10) { this.w("\\n" as u8*); }
        else { this.wb(c); }
        i += 1;
      }
      this.w("\" : " as u8*);
      let outFirst = true;
      for (let k = 0; k < opCount && k < ac; k += 1) {
        let ok = mod.asmOpKind[opStart + k] as i32;
        if (ok != 2 && ok != 3) continue;
        if (!outFirst) this.w(", " as u8*);
        outFirst = false;
        let nPtr = mod.asmOpNamePtr[opStart + k];
        let nLen = mod.asmOpNameLen[opStart + k];
        this.wb(91);
        for (let bi = 0; bi < nLen; bi += 1) this.wb((nPtr as u8*)[bi] as i32);
        this.w("] \"" as u8*);
        this.wb(61 if ok == 2 else 43); // = or +
        this.w(this.emitAsmConstraint(nPtr, nLen));
        this.w("\" (__ao_" as u8*); this.wi(k); this.wb(41);
      }
      this.w(" : " as u8*);
      let inFirst = true;
      for (let k = 0; k < opCount && k < ac; k += 1) {
        let ok = mod.asmOpKind[opStart + k] as i32;
        if (ok != 1) continue;
        if (!inFirst) this.w(", " as u8*);
        inFirst = false;
        let nPtr = mod.asmOpNamePtr[opStart + k];
        let nLen = mod.asmOpNameLen[opStart + k];
        this.wb(91);
        for (let bi = 0; bi < nLen; bi += 1) this.wb((nPtr as u8*)[bi] as i32);
        this.w("] \"" as u8*);
        this.w(this.emitAsmConstraint(nPtr, nLen));
        this.w("\" ((uint64_t)" as u8*); this.wVal(fn.argPool[ast + k]); this.w(")" as u8*);
      }
      this.w(" : \"memory\", \"cc\");\n" as u8*);
      for (let k = 0; k < opCount && k < ac; k += 1) {
        let ok = mod.asmOpKind[opStart + k] as i32;
        if (ok == 2 || ok == 3) {
          this.w("    ms_store_i64((ms_ptr_t)" as u8*); this.wVal(fn.argPool[ast + k]);
          this.w(", (int64_t)__ao_" as u8*); this.wi(k); this.w(");\n" as u8*);
        }
      }
      this.w("  }\n" as u8*);
    }
  }

  private emitBuiltin(fn: MirFunc, id: i32, ty: i32, dst: i32, ast: i32, ac: i32, imm: i64): void {
    let mod = this.mod;
    if (id == BUILTIN_INLINE_ASM) {
      this.emitInlineAsm(fn, imm as i32, ast, ac);
      return;
    }
    if (id == BUILTIN_SETJMP && ac >= 1) {
      unsafe {
        let hasDstS = dst >= 0 && ty != TY_MIR_VOID && mod.tyKind[ty] != MIR_TY_VOID;
        this.w("#ifndef MS_FREESTANDING\n" as u8*);
        this.w("  " as u8*);
        if (hasDstS) { this.wVal(dst); this.w(" = (int32_t)" as u8*); }
        this.w("setjmp(*(jmp_buf *)MS_ADDR(" as u8*);
        this.wVal(fn.argPool[ast]);
        this.w("));\n#else\n  " as u8*);
        if (hasDstS) { this.wVal(dst); this.w(" = 0;\n" as u8*); }
        this.w("#endif\n" as u8*);
      }
      return;
    }
    if (id == BUILTIN_LONGJMP && ac >= 2) {
      unsafe {
        this.w("#ifndef MS_FREESTANDING\n  { int __ljv = (int)" as u8*);
        this.wVal(fn.argPool[ast + 1]);
        this.w("; longjmp(*(jmp_buf *)MS_ADDR(" as u8*);
        this.wVal(fn.argPool[ast]);
        this.w("), __ljv ? __ljv : 1); }\n#else\n  __ms_trap();\n#endif\n" as u8*);
      }
      return;
    }
    unsafe { let hasDst = dst >= 0 && ty != TY_MIR_VOID && mod.tyKind[ty] != MIR_TY_VOID;
    // Scalar math builtins (zero-libc via __builtin_*)
    let mfn = "" as u8*;
    switch (id) {
      case BUILTIN_F64_SQRT: mfn = "__builtin_sqrt" as u8*; break;
      case BUILTIN_F64_FLOOR: mfn = "__builtin_floor" as u8*; break;
      case BUILTIN_F64_CEIL: mfn = "__builtin_ceil" as u8*; break;
      case BUILTIN_F64_NEAREST: mfn = "__builtin_rint" as u8*; break;
      case BUILTIN_F64_TRUNC: mfn = "__builtin_trunc" as u8*; break;
      case BUILTIN_F64_ABS: mfn = "__builtin_fabs" as u8*; break;
      case BUILTIN_F64_MIN: mfn = "ms_f64_min" as u8*; break;
      case BUILTIN_F64_MAX: mfn = "ms_f64_max" as u8*; break;
      case BUILTIN_F64_COPYSIGN: mfn = "__builtin_copysign" as u8*; break;
      case BUILTIN_F32_SQRT: mfn = "__builtin_sqrtf" as u8*; break;
      case BUILTIN_F32_FLOOR: mfn = "__builtin_floorf" as u8*; break;
      case BUILTIN_F32_CEIL: mfn = "__builtin_ceilf" as u8*; break;
      case BUILTIN_F32_NEAREST: mfn = "__builtin_rintf" as u8*; break;
      case BUILTIN_F32_TRUNC: mfn = "__builtin_truncf" as u8*; break;
      case BUILTIN_F32_ABS: mfn = "__builtin_fabsf" as u8*; break;
      case BUILTIN_F32_MIN: mfn = "ms_f32_min" as u8*; break;
      case BUILTIN_F32_MAX: mfn = "ms_f32_max" as u8*; break;
      case BUILTIN_F32_COPYSIGN: mfn = "__builtin_copysignf" as u8*; break;
      default: break;
    }
    if (mfn[0] != (0 as u8)) {
      this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*); this.w(mfn); this.wb(40);
      for (let k = 0; k < ac; k += 1) {
        if (k > 0) this.w(", " as u8*);
        this.wVal(fn.argPool[ast + k]);
      }
      this.w(");\n" as u8*);
      return;
    }
    // Bit-manipulation & rotate builtins
    let bfn = "" as u8*;
    let bIs64 = false;
    switch (id) {
      case BUILTIN_POPCNT32: bfn = "ms_popcnt32" as u8*; break;
      case BUILTIN_POPCNT64: bfn = "ms_popcnt64" as u8*; bIs64 = true; break;
      case BUILTIN_CTZ32: bfn = "ms_ctz32" as u8*; break;
      case BUILTIN_CTZ64: bfn = "ms_ctz64" as u8*; bIs64 = true; break;
      case BUILTIN_CLZ32: bfn = "ms_clz32" as u8*; break;
      case BUILTIN_CLZ64: bfn = "ms_clz64" as u8*; bIs64 = true; break;
      case BUILTIN_ROTL32: bfn = "ms_rotl32" as u8*; break;
      case BUILTIN_ROTL64: bfn = "ms_rotl64" as u8*; bIs64 = true; break;
      case BUILTIN_ROTR32: bfn = "ms_rotr32" as u8*; break;
      case BUILTIN_ROTR64: bfn = "ms_rotr64" as u8*; bIs64 = true; break;
      default: break;
    }
    if (bfn[0] != (0 as u8)) {
      if (hasDst) {
        let argCast = "(uint64_t)" as u8* if bIs64 else "(uint32_t)" as u8*;
        this.w("  " as u8*); this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty));
        this.w(")" as u8*); this.w(bfn); this.wb(40);
        for (let k = 0; k < ac; k += 1) {
          if (k > 0) this.w(", " as u8*);
          this.w(argCast); this.wVal(fn.argPool[ast + k]);
        }
        this.w(");\n" as u8*);
      }
      return;
    }
    // 128-bit SIMD builtins
    if (id == BUILTIN_SIMD_LOAD128) {
      this.w("  " as u8*); this.wVal(dst); this.w(" = ms_load_v128_as_" as u8*);
      if (ty == TY_MIR_F32X4) this.w("f32x4(" as u8*);
      else if (ty == TY_MIR_F64X2) this.w("f64x2(" as u8*);
      else if (ty == TY_MIR_I32X4) this.w("i32x4(" as u8*);
      else if (ty == TY_MIR_I64X2) this.w("i64x2(" as u8*);
      else this.w("v128(" as u8*);
      this.wVal(fn.argPool[ast]); this.w(");\n" as u8*);
      return;
    }
    if (id == BUILTIN_SIMD_STORE128) {
      this.w("  ms_store_v128_raw(" as u8*); this.wVal(fn.argPool[ast]);
      this.w(", (const void *)&" as u8*); this.wVal(fn.argPool[ast + 1]); this.w(");\n" as u8*);
      return;
    }
    if (id == BUILTIN_F32X4_SPLAT || id == BUILTIN_F64X2_SPLAT || id == BUILTIN_I32X4_SPLAT) {
      this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*);
      if (id == BUILTIN_F32X4_SPLAT) this.w("ms_f32x4_splat(" as u8*);
      else if (id == BUILTIN_F64X2_SPLAT) this.w("ms_f64x2_splat(" as u8*);
      else this.w("ms_i32x4_splat(" as u8*);
      this.wVal(fn.argPool[ast]); this.w(");\n" as u8*);
      return;
    }
    if (id == BUILTIN_F32X4_EXTRACT || id == BUILTIN_F64X2_EXTRACT || id == BUILTIN_I32X4_EXTRACT) {
      let wt = TY_MIR_F32X4 if id == BUILTIN_F32X4_EXTRACT else (TY_MIR_F64X2 if id == BUILTIN_F64X2_EXTRACT else TY_MIR_I32X4);
      this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*);
      this.wVecArg(fn.argPool[ast], wt); this.wb(91); this.wVal(fn.argPool[ast + 1]); this.w("];\n" as u8*);
      return;
    }
    if (id == BUILTIN_I32X4_ADD || id == BUILTIN_I32X4_SUB || id == BUILTIN_I32X4_MUL) {
      let iFn = "ms_i32x4_add(" as u8* if id == BUILTIN_I32X4_ADD else (
        "ms_i32x4_sub(" as u8* if id == BUILTIN_I32X4_SUB else "ms_i32x4_mul(" as u8*
      );
      this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*);
      if (ty != TY_MIR_I32X4) { this.w("MS_VBITCAST(" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(", " as u8*); }
      this.w(iFn); this.wVecArg(fn.argPool[ast], TY_MIR_I32X4); this.w(", " as u8*);
      this.wVecArg(fn.argPool[ast + 1], TY_MIR_I32X4); this.wb(41);
      if (ty != TY_MIR_I32X4) this.wb(41);
      this.w(";\n" as u8*);
      return;
    }
    if (
      id == BUILTIN_F32X4_ADD || id == BUILTIN_F64X2_ADD ||
      id == BUILTIN_F32X4_SUB || id == BUILTIN_F64X2_SUB ||
      id == BUILTIN_F32X4_MUL || id == BUILTIN_F64X2_MUL ||
      id == BUILTIN_F32X4_DIV || id == BUILTIN_F64X2_DIV ||
      id == BUILTIN_I32X4_AND || id == BUILTIN_V128_AND ||
      id == BUILTIN_I32X4_OR || id == BUILTIN_V128_OR ||
      id == BUILTIN_I32X4_XOR || id == BUILTIN_V128_XOR
    ) {
      let wt = TY_MIR_F32X4;
      if (id == BUILTIN_F64X2_ADD || id == BUILTIN_F64X2_SUB || id == BUILTIN_F64X2_MUL || id == BUILTIN_F64X2_DIV) wt = TY_MIR_F64X2;
      else if (id == BUILTIN_I32X4_AND || id == BUILTIN_I32X4_OR || id == BUILTIN_I32X4_XOR) wt = TY_MIR_I32X4;
      else if (id == BUILTIN_V128_AND || id == BUILTIN_V128_OR || id == BUILTIN_V128_XOR) wt = 13; // TY_MIR_V128
      let bop = " + " as u8*;
      if (id == BUILTIN_F32X4_SUB || id == BUILTIN_F64X2_SUB) bop = " - " as u8*;
      else if (id == BUILTIN_F32X4_MUL || id == BUILTIN_F64X2_MUL) bop = " * " as u8*;
      else if (id == BUILTIN_F32X4_DIV || id == BUILTIN_F64X2_DIV) bop = " / " as u8*;
      else if (id == BUILTIN_I32X4_AND || id == BUILTIN_V128_AND) bop = " & " as u8*;
      else if (id == BUILTIN_I32X4_OR || id == BUILTIN_V128_OR) bop = " | " as u8*;
      else if (id == BUILTIN_I32X4_XOR || id == BUILTIN_V128_XOR) bop = " ^ " as u8*;
      this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*);
      if (ty != wt) { this.w("MS_VBITCAST(" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(", " as u8*); }
      this.wb(40); this.wVecArg(fn.argPool[ast], wt); this.w(bop); this.wVecArg(fn.argPool[ast + 1], wt); this.wb(41);
      if (ty != wt) this.wb(41);
      this.w(";\n" as u8*);
      return;
    }
    if (id == BUILTIN_V128_NOT) {
      this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*);
      if (ty != 13) { this.w("MS_VBITCAST(" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(", " as u8*); }
      this.w("~" as u8*); this.wVecArg(fn.argPool[ast], 13);
      if (ty != 13) this.wb(41);
      this.w(";\n" as u8*);
      return;
    }
    if (id == BUILTIN_I32X4_NEG) {
      this.w("  " as u8*); this.wVal(dst); this.w(" = ms_i32x4_neg(" as u8*);
      this.wVecArg(fn.argPool[ast], TY_MIR_I32X4); this.w(");\n" as u8*);
      return;
    }
    if (id == BUILTIN_F32X4_NEG || id == BUILTIN_F64X2_NEG) {
      let wt = TY_MIR_F32X4 if id == BUILTIN_F32X4_NEG else TY_MIR_F64X2;
      this.w("  " as u8*); this.wVal(dst); this.w(" = -" as u8*); this.wVecArg(fn.argPool[ast], wt); this.w(";\n" as u8*);
      return;
    }
    if (id == BUILTIN_MIR_SP_SAVE) {
      if (hasDst) {
        this.w("  " as u8*); this.wVal(dst); this.w(" = (int32_t)__ms_sp;\n" as u8*);
      }
      return;
    }
    if (id == BUILTIN_MIR_SP_RESTORE) {
      if (ac >= 1) {
        this.w("  __ms_sp = (uint32_t)" as u8*); this.wVal(fn.argPool[ast]); this.w(";\n" as u8*);
      }
      return;
    }
    if (id == BUILTIN_STACK_ALLOC) {
      this.w("  " as u8*); this.wVal(dst); this.w(" = ms_stack_alloc_zero((uint32_t)" as u8*);
      if (ac >= 1) this.wVal(fn.argPool[ast]);
      else this.w("8u" as u8*);
      this.w(");\n" as u8*);
      return;
    }
    if (id == BUILTIN_CALL_INDIRECT1) {
      this.w("  " as u8*);
      if (hasDst) { this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(")" as u8*); }
      this.w("__ms_call_indirect1((int32_t)" as u8*);
      if (ac >= 1) this.wVal(fn.argPool[ast]); else this.w("0" as u8*);
      this.w(", (int32_t)" as u8*);
      if (ac >= 2) this.wVal(fn.argPool[ast + 1]); else this.w("0" as u8*);
      this.w(");\n" as u8*);
      return;
    }
    if (id == BUILTIN_CALL_INDIRECT_RANGE) {
      this.w("  " as u8*);
      if (hasDst) { this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(")" as u8*); }
      this.w("__ms_call_indirect_range((int32_t)" as u8*);
      if (ac >= 1) this.wVal(fn.argPool[ast]); else this.w("0" as u8*);
      this.w(", (int32_t)" as u8*);
      if (ac >= 2) this.wVal(fn.argPool[ast + 1]); else this.w("0" as u8*);
      this.w(", (int32_t)" as u8*);
      if (ac >= 3) this.wVal(fn.argPool[ast + 2]); else this.w("0" as u8*);
      this.w(", (int32_t)" as u8*);
      if (ac >= 4) this.wVal(fn.argPool[ast + 3]); else this.w("0" as u8*);
      this.w(");\n" as u8*);
      return;
    }
    if (id == BUILTIN_TRAP) {
      this.w("  __ms_trap();\n" as u8*);
      return;
    }
    if (id == BUILTIN_IO_BARRIER) {
      this.w("  ms_io_barrier();\n" as u8*);
      return;
    }
    if (id == BUILTIN_THREAD_YIELD) {
      this.w("  ms_thread_yield();\n" as u8*);
      return;
    }
    if (id == BUILTIN_THREAD_ID) {
      if (hasDst) { this.w("  " as u8*); this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(")ms_thread_id();\n" as u8*); }
      return;
    }
    if (id == BUILTIN_THREAD_SPAWN) {
      this.w("  " as u8*);
      if (hasDst) { this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(")" as u8*); }
      this.w("ms_thread_spawn((uint32_t)(" as u8*);
      if (ac >= 1) this.wVal(fn.argPool[ast]); else this.w("0u" as u8*);
      this.w("), (uint32_t)(" as u8*);
      if (ac >= 2) this.wVal(fn.argPool[ast + 1]); else this.w("0u" as u8*);
      this.w("), (uint32_t)(" as u8*);
      if (ac >= 3) this.wVal(fn.argPool[ast + 2]); else this.w("0u" as u8*);
      this.w("));\n" as u8*);
      return;
    }
    if (id == BUILTIN_THREAD_JOIN) {
      this.w("  " as u8*);
      if (hasDst) { this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(")" as u8*); }
      this.w("ms_thread_join((int32_t)(" as u8*);
      if (ac >= 1) this.wVal(fn.argPool[ast]); else this.w("0" as u8*);
      this.w("));\n" as u8*);
      return;
    }
    if (id == BUILTIN_ATOMIC_WAIT) {
      this.w("  " as u8*);
      if (hasDst) { this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(")" as u8*); }
      this.w("ms_atomic_wait32((uint32_t)(" as u8*);
      if (ac >= 1) this.wVal(fn.argPool[ast]); else this.w("0u" as u8*);
      this.w("), (int32_t)(" as u8*);
      if (ac >= 2) this.wVal(fn.argPool[ast + 1]); else this.w("0" as u8*);
      this.w("), (int64_t)(" as u8*);
      if (ac >= 3) this.wVal(fn.argPool[ast + 2]); else this.w("-1" as u8*);
      this.w("));\n" as u8*);
      return;
    }
    if (id == BUILTIN_ATOMIC_WAIT64) {
      this.w("  " as u8*);
      if (hasDst) { this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(")" as u8*); }
      this.w("ms_atomic_wait64((uint32_t)(" as u8*);
      if (ac >= 1) this.wVal(fn.argPool[ast]); else this.w("0u" as u8*);
      this.w("), (int64_t)(" as u8*);
      if (ac >= 2) this.wVal(fn.argPool[ast + 1]); else this.w("0LL" as u8*);
      this.w("), (int64_t)(" as u8*);
      if (ac >= 3) this.wVal(fn.argPool[ast + 2]); else this.w("-1" as u8*);
      this.w("));\n" as u8*);
      return;
    }
    if (id == BUILTIN_ATOMIC_NOTIFY) {
      this.w("  " as u8*);
      if (hasDst) { this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(")" as u8*); }
      this.w("ms_atomic_notify((uint32_t)(" as u8*);
      if (ac >= 1) this.wVal(fn.argPool[ast]); else this.w("0u" as u8*);
      this.w("), (uint32_t)(" as u8*);
      if (ac >= 2) this.wVal(fn.argPool[ast + 1]); else this.w("0xffffffffu" as u8*);
      this.w("));\n" as u8*);
      return;
    }
    if (id == BUILTIN_CLI) { this.w("  ms_bm_cli();\n" as u8*); return; }
    if (id == BUILTIN_STI) { this.w("  ms_bm_sti();\n" as u8*); return; }
    if (id == BUILTIN_HLT) { this.w("  ms_bm_hlt();\n" as u8*); return; }
    if (id == BUILTIN_INB || id == BUILTIN_INW || id == BUILTIN_INL) {
      this.w("  " as u8*);
      if (hasDst) { this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(")" as u8*); }
      if (id == BUILTIN_INB) this.w("((uint32_t)ms_bm_inb((uint16_t)(" as u8*);
      else if (id == BUILTIN_INW) this.w("((uint32_t)ms_bm_inw((uint16_t)(" as u8*);
      else this.w("(ms_bm_inl((uint16_t)(" as u8*);
      if (ac >= 1) this.wVal(fn.argPool[ast]); else this.w("0u" as u8*);
      if (id == BUILTIN_INL) this.w(")));\n" as u8*);
      else this.w(")));\n" as u8*);
      return;
    }
    if (id == BUILTIN_OUTB || id == BUILTIN_OUTW || id == BUILTIN_OUTL) {
      if (ac >= 2) {
        if (id == BUILTIN_OUTB) {
          this.w("  ms_bm_outb((uint16_t)(" as u8*); this.wVal(fn.argPool[ast]);
          this.w("), (uint8_t)(" as u8*); this.wVal(fn.argPool[ast + 1]); this.w("));\n" as u8*);
        } else if (id == BUILTIN_OUTW) {
          this.w("  ms_bm_outw((uint16_t)(" as u8*); this.wVal(fn.argPool[ast]);
          this.w("), (uint16_t)(" as u8*); this.wVal(fn.argPool[ast + 1]); this.w("));\n" as u8*);
        } else {
          this.w("  ms_bm_outl((uint16_t)(" as u8*); this.wVal(fn.argPool[ast]);
          this.w("), (uint32_t)(" as u8*); this.wVal(fn.argPool[ast + 1]); this.w("));\n" as u8*);
        }
      }
      return;
    }
    if (id == BUILTIN_RDTSC) {
      if (hasDst) { this.w("  " as u8*); this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(")ms_bm_rdtsc();\n" as u8*); }
      else this.w("  (void)ms_bm_rdtsc();\n" as u8*);
      return;
    }
    if (id == BUILTIN_READ_CR3) {
      if (hasDst) { this.w("  " as u8*); this.wVal(dst); this.w(" = (" as u8*); this.w(mirCTypeStr(mod, ty)); this.w(")ms_bm_read_cr3();\n" as u8*); }
      else this.w("  (void)ms_bm_read_cr3();\n" as u8*);
      return;
    }
    if (id == BUILTIN_WRITE_CR3) {
      if (ac >= 1) {
        this.w("  ms_bm_write_cr3((uint64_t)(" as u8*); this.wVal(fn.argPool[ast]); this.w("));\n" as u8*);
      }
      return;
    }
    if (id == BUILTIN_INVLPG) {
      if (ac >= 1) {
        this.w("  ms_bm_invlpg((uintptr_t)(" as u8*); this.wVal(fn.argPool[ast]); this.w("));\n" as u8*);
      }
      return;
    }
    if (id == BUILTIN_STATIC_ASSERT || id == BUILTIN_WORKGROUP_STORE_F32) {
      return;
    }
    if (
      id == BUILTIN_F32X4_MIN || id == BUILTIN_F32X4_MAX || id == BUILTIN_F32X4_SQRT || id == BUILTIN_F32X4_ABS ||
      id == BUILTIN_F32X4_FLOOR || id == BUILTIN_F32X4_CEIL || id == BUILTIN_F32X4_TRUNC || id == BUILTIN_F32X4_NEAREST
    ) {
      let vfn = "ms_f32x4_min(" as u8* if id == BUILTIN_F32X4_MIN else (
        "ms_f32x4_max(" as u8* if id == BUILTIN_F32X4_MAX else (
          "ms_f32x4_sqrt(" as u8* if id == BUILTIN_F32X4_SQRT else (
            "ms_f32x4_abs(" as u8* if id == BUILTIN_F32X4_ABS else (
              "ms_f32x4_floor(" as u8* if id == BUILTIN_F32X4_FLOOR else (
                "ms_f32x4_ceil(" as u8* if id == BUILTIN_F32X4_CEIL else (
                  "ms_f32x4_trunc(" as u8* if id == BUILTIN_F32X4_TRUNC else "ms_f32x4_nearest(" as u8*
                )
              )
            )
          )
        )
      );
      this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*); this.w(vfn);
      this.wVecArg(fn.argPool[ast], TY_MIR_F32X4);
      if (id == BUILTIN_F32X4_MIN || id == BUILTIN_F32X4_MAX) {
        this.w(", " as u8*); this.wVecArg(fn.argPool[ast + 1], TY_MIR_F32X4);
      }
      this.w(");\n" as u8*);
      return;
    }
    if (
      id == BUILTIN_F64X2_MIN || id == BUILTIN_F64X2_MAX || id == BUILTIN_F64X2_SQRT || id == BUILTIN_F64X2_ABS ||
      id == BUILTIN_F64X2_FLOOR || id == BUILTIN_F64X2_CEIL || id == BUILTIN_F64X2_TRUNC || id == BUILTIN_F64X2_NEAREST
    ) {
      let vfn = "ms_f64x2_min(" as u8* if id == BUILTIN_F64X2_MIN else (
        "ms_f64x2_max(" as u8* if id == BUILTIN_F64X2_MAX else (
          "ms_f64x2_sqrt(" as u8* if id == BUILTIN_F64X2_SQRT else (
            "ms_f64x2_abs(" as u8* if id == BUILTIN_F64X2_ABS else (
              "ms_f64x2_floor(" as u8* if id == BUILTIN_F64X2_FLOOR else (
                "ms_f64x2_ceil(" as u8* if id == BUILTIN_F64X2_CEIL else (
                  "ms_f64x2_trunc(" as u8* if id == BUILTIN_F64X2_TRUNC else "ms_f64x2_nearest(" as u8*
                )
              )
            )
          )
        )
      );
      this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*); this.w(vfn);
      this.wVecArg(fn.argPool[ast], TY_MIR_F64X2);
      if (id == BUILTIN_F64X2_MIN || id == BUILTIN_F64X2_MAX) {
        this.w(", " as u8*); this.wVecArg(fn.argPool[ast + 1], TY_MIR_F64X2);
      }
      this.w(");\n" as u8*);
      return;
    }
    if (id == BUILTIN_I32X4_MIN_S || id == BUILTIN_I32X4_MAX_S || id == BUILTIN_I32X4_ABS) {
      let vfn = "ms_i32x4_min_s(" as u8* if id == BUILTIN_I32X4_MIN_S else (
        "ms_i32x4_max_s(" as u8* if id == BUILTIN_I32X4_MAX_S else "ms_i32x4_abs(" as u8*
      );
      this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*); this.w(vfn);
      this.wVecArg(fn.argPool[ast], TY_MIR_I32X4);
      if (id == BUILTIN_I32X4_MIN_S || id == BUILTIN_I32X4_MAX_S) {
        this.w(", " as u8*); this.wVecArg(fn.argPool[ast + 1], TY_MIR_I32X4);
      }
      this.w(");\n" as u8*);
      return;
    }
    if (id == BUILTIN_CT_DECLASSIFY_I32 && ac >= 1 && hasDst) {
      this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*); this.wVal(fn.argPool[ast]); this.w(";\n" as u8*);
      return;
    }
    if (id == BUILTIN_TARGET_MODE && hasDst) {
      this.w("  " as u8*); this.wVal(dst); this.w(" = 1;\n" as u8*);
      return;
    }
    if (id == BUILTIN_SYSCALL && hasDst) {
      this.w("  " as u8*); this.wVal(dst); this.w(" = -1LL;\n" as u8*);
      return;
    }
    if (id == BUILTIN_WORKGROUP_STORE_F32 && ac >= 2) {
      this.w("  ms_wg_store_f32((int32_t)" as u8*);
      this.wVal(fn.argPool[ast]); this.w(", (float)" as u8*);
      this.wVal(fn.argPool[ast + 1]); this.w(");\n" as u8*);
      return;
    }
    if (id == BUILTIN_WORKGROUP_LOAD_F32 && ac >= 1 && hasDst) {
      this.w("  " as u8*); this.wVal(dst); this.w(" = ms_wg_load_f32((int32_t)" as u8*);
      this.wVal(fn.argPool[ast]); this.w(");\n" as u8*);
      return;
    }
    if (hasDst && (id == BUILTIN_THREAD_ID_X || id == BUILTIN_THREAD_ID_Y || id == BUILTIN_THREAD_ID_Z)) {
      let comp = "0" as u8* if id == BUILTIN_THREAD_ID_X else ("1" as u8* if id == BUILTIN_THREAD_ID_Y else "2" as u8*);
      this.w("  " as u8*); this.wVal(dst); this.w(" = (int32_t)__ms_gpu_tid[" as u8*); this.w(comp); this.w("];\n" as u8*);
      return;
    }
    if (hasDst && (id == BUILTIN_LOCAL_ID_X || id == BUILTIN_LOCAL_ID_Y || id == BUILTIN_LOCAL_ID_Z)) {
      let comp = "0" as u8* if id == BUILTIN_LOCAL_ID_X else ("1" as u8* if id == BUILTIN_LOCAL_ID_Y else "2" as u8*);
      this.w("  " as u8*); this.wVal(dst); this.w(" = (int32_t)__ms_gpu_lid[" as u8*); this.w(comp); this.w("];\n" as u8*);
      return;
    }
    if (hasDst && (id == BUILTIN_WORKGROUP_ID_X || id == BUILTIN_WORKGROUP_ID_Y || id == BUILTIN_WORKGROUP_ID_Z)) {
      let comp = "0" as u8* if id == BUILTIN_WORKGROUP_ID_X else ("1" as u8* if id == BUILTIN_WORKGROUP_ID_Y else "2" as u8*);
      this.w("  " as u8*); this.wVal(dst); this.w(" = (int32_t)__ms_gpu_wgid[" as u8*); this.w(comp); this.w("];\n" as u8*);
      return;
    }
    if (hasDst && (id == BUILTIN_NUM_WORKGROUPS_X || id == BUILTIN_NUM_WORKGROUPS_Y || id == BUILTIN_NUM_WORKGROUPS_Z)) {
      let comp = "0" as u8* if id == BUILTIN_NUM_WORKGROUPS_X else ("1" as u8* if id == BUILTIN_NUM_WORKGROUPS_Y else "2" as u8*);
      this.w("  " as u8*); this.wVal(dst); this.w(" = (int32_t)__ms_gpu_nwg[" as u8*); this.w(comp); this.w("];\n" as u8*);
      return;
    }
    if (hasDst && id == BUILTIN_SUBGROUP_ID) {
      this.w("  " as u8*); this.wVal(dst); this.w(" = (int32_t)__ms_gpu_sg_id;\n" as u8*);
      return;
    }
    if (hasDst && id == BUILTIN_SUBGROUP_SIZE) {
      this.w("  " as u8*); this.wVal(dst); this.w(" = (int32_t)__ms_gpu_sg_size;\n" as u8*);
      return;
    }
    if (hasDst && id == BUILTIN_SUBGROUP_INVOCATION_ID) {
      this.w("  " as u8*); this.wVal(dst); this.w(" = (int32_t)__ms_gpu_sg_inv;\n" as u8*);
      return;
    }
    if (
      hasDst && (
        id == BUILTIN_SUBGROUP_BALLOT ||
        id == BUILTIN_READ_CR2 || id == BUILTIN_RDMSR
      )
    ) {
      this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*); this.w(mirCZeroExpr(mod, ty)); this.w(";\n" as u8*);
      return;
    }
    if (hasDst) {
      this.w("  " as u8*); this.wVal(dst); this.w(" = " as u8*); this.w(mirCZeroExpr(mod, ty)); this.w(";\n" as u8*);
    } }
  }

  emitIndirectDispatchers(): void {
    let mod = this.mod;
    unsafe { let is32IntPtrBool = (ty: i32): bool => {
      if (ty <= 0 || ty >= mod.tyCount) return false;
      unsafe { let k = mod.tyKind[ty];
      if (k == MIR_TY_BOOL || k == MIR_TY_PTR) return true;
      if (k == MIR_TY_INT && mod.tyBits[ty] <= 32) return true;
      return false; }
    };
    if (!this.splitMode) this.w("static " as u8*);
    this.w("int32_t __ms_call_indirect1(int32_t fnIdx, int32_t a0) {\n" as u8*);
    this.w("  switch (fnIdx) {\n" as u8*);
    for (let i = 0; i < mod.fnCount; i += 1) {
      let f = mod.getFunc(i);
      if (f.linkage == LINK_IMPORT && (f.fnFlags & FN_FLAG_VARIADIC) != 0) continue;
      if (f.paramCount != 1) continue;
      if (!is32IntPtrBool(f.valTy[f.paramValStart])) continue;
      let isVoidRet = f.retTy == TY_MIR_VOID || mod.tyKind[f.retTy] == MIR_TY_VOID;
      if (!isVoidRet && !is32IntPtrBool(f.retTy)) continue;
      this.w("    case " as u8*); this.wi(f.id); this.w(": " as u8*);
      if (isVoidRet) {
        this.wFn(f.id); this.w("((" as u8*); this.w(mirCTypeStr(mod, f.valTy[f.paramValStart]));
        this.w(")a0); return 0;\n" as u8*);
      } else {
        this.w("return (int32_t)" as u8*); this.wFn(f.id); this.w("((" as u8*);
        this.w(mirCTypeStr(mod, f.valTy[f.paramValStart])); this.w(")a0);\n" as u8*);
      }
    }
    this.w("    default: __builtin_trap();\n  }\n}\n\n" as u8*);

    if (!this.splitMode) this.w("static " as u8*);
    this.w("int32_t __ms_call_indirect_range(int32_t fnIdx, int32_t lo, int32_t hi, int32_t ctx) {\n" as u8*);
    this.w("  switch (fnIdx) {\n" as u8*);
    for (let i = 0; i < mod.fnCount; i += 1) {
      let f = mod.getFunc(i);
      if (f.linkage == LINK_IMPORT && (f.fnFlags & FN_FLAG_VARIADIC) != 0) continue;
      if (f.paramCount != 3) continue;
      if (!is32IntPtrBool(f.valTy[f.paramValStart])) continue;
      if (!is32IntPtrBool(f.valTy[f.paramValStart + 1])) continue;
      if (!is32IntPtrBool(f.valTy[f.paramValStart + 2])) continue;
      let isVoidRet = f.retTy == TY_MIR_VOID || mod.tyKind[f.retTy] == MIR_TY_VOID;
      if (!isVoidRet && !is32IntPtrBool(f.retTy)) continue;
      this.w("    case " as u8*); this.wi(f.id); this.w(": " as u8*);
      if (isVoidRet) {
        this.wFn(f.id); this.w("((" as u8*); this.w(mirCTypeStr(mod, f.valTy[f.paramValStart]));
        this.w(")lo, (" as u8*); this.w(mirCTypeStr(mod, f.valTy[f.paramValStart + 1]));
        this.w(")hi, (" as u8*); this.w(mirCTypeStr(mod, f.valTy[f.paramValStart + 2]));
        this.w(")ctx); return 0;\n" as u8*);
      } else {
        this.w("return (int32_t)" as u8*); this.wFn(f.id); this.w("((" as u8*);
        this.w(mirCTypeStr(mod, f.valTy[f.paramValStart])); this.w(")lo, (" as u8*);
        this.w(mirCTypeStr(mod, f.valTy[f.paramValStart + 1])); this.w(")hi, (" as u8*);
        this.w(mirCTypeStr(mod, f.valTy[f.paramValStart + 2])); this.w(")ctx);\n" as u8*);
      }
    } }
    this.w("    default: __builtin_trap();\n  }\n}\n\n" as u8*);
  }

  emitOpenWorldVtables(): void {
    let mod = this.mod;
    let hasAny = false;
    for (let i = 0; i < mod.fnCount; i += 1) {
      let f = mod.getFunc(i);
      if (f.linkage == LINK_EXPORT && c23BytesContains(f.namePtr, f.nameLen, "__dyn_from_" as usize, 11)) {
        hasAny = true;
        break;
      }
    }
    if (!hasAny && !this.sharedMode) return;
    this.w("/* Open-world export interface canonical 2-word C ABI */\n" as u8*);
    this.w("typedef struct { uintptr_t data; uintptr_t vtable; } ms_dyn_fatptr_t;\n\n" as u8*);
    if (!hasAny) return;
    let maxSlots = 64;
    unsafe { let slotIds = alloc((maxSlots as usize) * 4) as i32*;
    for (let i = 0; i < mod.fnCount; i += 1) {
      let f = mod.getFunc(i);
      if (f.linkage != LINK_EXPORT || f.linkage == LINK_IMPORT) continue;
      if (!c23BytesContains(f.namePtr, f.nameLen, "__dyn_from_" as usize, 11)) continue;
      let slotCount = 0;
      for (let bi = 0; bi < f.blkCount; bi += 1) {
        let ii = f.blkFirstInst[bi];
        while (ii >= 0) {
          if ((f.instOp[ii] as i32) == MIR_OP_FN_ADDR) {
            if (slotCount < maxSlots) {
              slotIds[slotCount] = f.instImm64[ii] as i32;
              slotCount += 1;
            }
          }
          ii = f.instNext[ii];
        }
      }
      if (slotCount <= 0) continue;
      if (this.sharedMode) this.w("MS_EXPORT_SYM " as u8*);
      else this.w("static " as u8*);
      this.w("void (*const __ms_ovtab_" as u8*);
      this.wSanitizedBytes(f.namePtr, f.nameLen);
      this.w("[" as u8*);
      this.wi(slotCount);
      this.w("])(void) = {\n" as u8*);
      for (let si = 0; si < slotCount; si += 1) {
        this.w("  (void (*)(void))" as u8*);
        this.wFn(slotIds[si]);
        if (si + 1 < slotCount) this.w("," as u8*);
        this.w("\n" as u8*);
      }
      this.w("};\n\n" as u8*);
    } }
  }

  emitSharedLibCtor(): void {
    if (!this.sharedMode) return;
    this.w("#if (defined(__GNUC__) || defined(__clang__)) && !defined(MS_FREESTANDING)\n" as u8*);
    this.w("__attribute__((constructor))\n" as u8*);
    this.w("static void __ms_shared_ctor(void) { __ms_init(); }\n" as u8*);
    this.w("#endif\n\n" as u8*);
  }

  emitFreestandingExports(): void {
    let mod = this.mod;
    let hasExports = false;
    for (let i = 0; i < mod.fnCount; i += 1) {
      let f = mod.getFunc(i);
      if (f.linkage == LINK_EXPORT && isValidFreestandingExportNameMir(f.namePtr, f.nameLen)) {
        hasExports = true;
        break;
      }
    }
    if (!hasExports) return;
    this.w("#ifdef MS_FREESTANDING\n" as u8*);
    for (let i = 0; i < mod.fnCount; i += 1) {
      let f = mod.getFunc(i);
      if (f.linkage != LINK_EXPORT || !isValidFreestandingExportNameMir(f.namePtr, f.nameLen)) continue;
      unsafe { let isVoidRet = f.retTy == TY_MIR_VOID || mod.tyKind[f.retTy] == MIR_TY_VOID;
      this.w(mirCTypeStr(mod, f.retTy));
      this.wb(32);
      this.wSanitizedBytes(f.namePtr, f.nameLen);
      this.wb(40);
      if (f.paramCount == 0) {
        this.w("void" as u8*);
      } else {
        for (let pi = 0; pi < f.paramCount; pi += 1) {
          if (pi > 0) this.w(", " as u8*);
          let pv = f.paramValStart + pi;
          this.w(mirCTypeStr(mod, f.valTy[pv]));
          this.w(" msp_" as u8*);
          this.wi(pi);
        }
      }
      this.w(") { " as u8*);
      if (!isVoidRet) this.w("return " as u8*); }
      this.wFn(f.id);
      this.wb(40);
      for (let pi = 0; pi < f.paramCount; pi += 1) {
        if (pi > 0) this.w(", " as u8*);
        this.w("msp_" as u8*);
        this.wi(pi);
      }
      this.w("); }\n" as u8*);
    }
    this.w("#endif\n\n" as u8*);
  }

  emitTestMain(): void {
    if (this.sharedMode) return;
    let mod = this.mod;
    let mainFnId = -1;
    let testCount = 0;
    for (let i = 0; i < mod.fnCount; i += 1) {
      let f = mod.getFunc(i);
      if (f.linkage != LINK_EXPORT || f.paramCount != 0) continue;
      if (f.nameLen == 4 && bytesSliceEqual(f.namePtr, 4, "main" as usize, 4)) mainFnId = f.id;
      else if (f.nameLen >= 5 && bytesSliceEqual(f.namePtr, 5, "test_" as usize, 5)) testCount += 1;
    }
    this.w("#if defined(MS_TEST_MAIN) && !defined(MS_FREESTANDING)\n" as u8*);
    this.w("int main(int argc, char **argv) {\n" as u8*);
    this.w("  __ms_argc = argc;\n  __ms_argv = argv;\n  __ms_init();\n" as u8*);
    if (mainFnId >= 0) {
      let mf = mod.getFunc(mainFnId);
      unsafe { if (mf.retTy == TY_MIR_VOID || mod.tyKind[mf.retTy] == MIR_TY_VOID) {
        this.w("  " as u8*); this.wFn(mainFnId); this.w("();\n  __ms_join_all_threads();\n  return 0;\n" as u8*);
      } else {
        this.w("  int __rc = (int)" as u8*); this.wFn(mainFnId); this.w("();\n  __ms_join_all_threads();\n  return __rc;\n" as u8*);
      } }
    } else if (testCount > 0) {
      this.w("  int __ms_fail = 0;\n" as u8*);
      for (let i = 0; i < mod.fnCount; i += 1) {
        let f = mod.getFunc(i);
        if (f.linkage != LINK_EXPORT || f.paramCount != 0) continue;
        if (f.nameLen >= 5 && bytesSliceEqual(f.namePtr, 5, "test_" as usize, 5)) {
          unsafe { if (f.retTy == TY_MIR_VOID || mod.tyKind[f.retTy] == MIR_TY_VOID) {
            this.w("  __ms_reset(); " as u8*); this.wFn(f.id); this.w("();\n" as u8*);
          } else {
            this.w("  { __ms_reset(); int __rc = (int)" as u8*); this.wFn(f.id);
            this.w("(); if (__rc != 0) { fprintf(stderr, \"FAIL " as u8*);
            this.wSanitizedBytes(f.namePtr, f.nameLen);
            this.w(" %d\\n\", __rc); __ms_fail = 1; } }\n" as u8*);
          } }
        }
      }
      this.w("  __ms_join_all_threads();\n" as u8*);
      this.w("  return __ms_fail;\n" as u8*);
    } else {
      this.w("  __ms_join_all_threads();\n  return 0;\n" as u8*);
    }
    this.w("}\n#endif\n" as u8*);
    if (mainFnId >= 0) {
      let mf = mod.getFunc(mainFnId);
      this.w("#if !defined(MS_TEST_MAIN) && !defined(MS_FREESTANDING)\n" as u8*);
      this.w("int main(int argc, char **argv) {\n" as u8*);
      this.w("  __ms_argc = argc;\n  __ms_argv = argv;\n  __ms_init();\n" as u8*);
      unsafe { if (mf.retTy == TY_MIR_VOID || mod.tyKind[mf.retTy] == MIR_TY_VOID) {
        this.w("  " as u8*); this.wFn(mainFnId); this.w("();\n  __ms_join_all_threads();\n  return 0;\n}\n#endif\n" as u8*);
      } else {
        this.w("  int __rc = (int)" as u8*); this.wFn(mainFnId); this.w("();\n  __ms_join_all_threads();\n  return __rc;\n}\n#endif\n" as u8*);
      } }
    }
  }
}

function emitC23MirInternal(mod: MirModule, sharedMode: bool): ByteBuffer {
  let out = new ByteBuffer(16384);
  let cw = new C23MirWriter(out, mod);
  cw.sharedMode = sharedMode;

  let usesThreads = false;
  for (let i = 0; i < mod.fnCount; i += 1) {
    let f = mod.getFunc(i);
    if (f.linkage == LINK_IMPORT) continue;
    for (let bi = 0; bi < f.blkCount; bi += 1) {
      unsafe { let ii = f.blkFirstInst[bi];
      while (ii >= 0) {
        if ((f.instOp[ii] as i32) == MIR_OP_BUILTIN) {
          let bid = f.instExtra[ii];
          if (
            bid == BUILTIN_THREAD_SPAWN ||
            bid == BUILTIN_THREAD_JOIN ||
            bid == BUILTIN_ATOMIC_WAIT ||
            bid == BUILTIN_ATOMIC_WAIT64
          ) {
            usesThreads = true;
            break;
          }
        }
        ii = f.instNext[ii];
      } }
      if (usesThreads) break;
    }
    if (usesThreads) break;
  }

  let stackBase = (mod.dataLen + 15) & ~15;
  if (stackBase < 65536) stackBase = 65536;
  let stackLimit = stackBase + 262144;
  let bumpStart = (stackLimit + 32 * 65536) if usesThreads else stackLimit;
  let minPages = (bumpStart + 65535) / 65536;
  if (minPages < 16) minPages = 16;

  cw.emitPreamble(stackBase, stackLimit, bumpStart, minPages);
  // Emit hardware SIMD overrides for GCC/Clang x86 (SSE/SSSE3/SSE4.1) so vector
  // sqrt/floor/ceil/trunc/nearest/abs/min/max compile to native SIMD instructions
  // without scalar per-lane loops; falls back to c23-runtime.ms helpers otherwise.
  cw.w("#if defined(__GNUC__) && (defined(__SSE__) || defined(__SSE2__) || defined(__SSSE3__) || defined(__SSE4_1__))\n" as u8*);
  cw.w("#include <immintrin.h>\n" as u8*);
  cw.w("#if defined(__SSE__)\n" as u8*);
  cw.w("static inline ms_f32x4 ms_hw_f32x4_sqrt(ms_f32x4 a) { __m128 v; __builtin_memcpy(&v, &a, 16u); v = _mm_sqrt_ps(v); ms_f32x4 r; __builtin_memcpy(&r, &v, 16u); return r; }\n" as u8*);
  cw.w("#undef ms_f32x4_sqrt\n#define ms_f32x4_sqrt ms_hw_f32x4_sqrt\n#endif\n" as u8*);
  cw.w("#if defined(__SSE2__)\n" as u8*);
  cw.w("static inline ms_f64x2 ms_hw_f64x2_sqrt(ms_f64x2 a) { __m128d v; __builtin_memcpy(&v, &a, 16u); v = _mm_sqrt_pd(v); ms_f64x2 r; __builtin_memcpy(&r, &v, 16u); return r; }\n" as u8*);
  cw.w("#undef ms_f64x2_sqrt\n#define ms_f64x2_sqrt ms_hw_f64x2_sqrt\n#endif\n" as u8*);
  cw.w("#if defined(__SSSE3__)\n" as u8*);
  cw.w("static inline ms_i32x4 ms_hw_i32x4_abs(ms_i32x4 a) { __m128i v; __builtin_memcpy(&v, &a, 16u); v = _mm_abs_epi32(v); ms_i32x4 r; __builtin_memcpy(&r, &v, 16u); return r; }\n" as u8*);
  cw.w("#undef ms_i32x4_abs\n#define ms_i32x4_abs ms_hw_i32x4_abs\n#endif\n" as u8*);
  cw.w("#if defined(__SSE4_1__)\n" as u8*);
  cw.w("static inline ms_f32x4 ms_hw_f32x4_floor(ms_f32x4 a) { __m128 v; __builtin_memcpy(&v, &a, 16u); v = _mm_floor_ps(v); ms_f32x4 r; __builtin_memcpy(&r, &v, 16u); return r; }\n" as u8*);
  cw.w("static inline ms_f32x4 ms_hw_f32x4_ceil(ms_f32x4 a) { __m128 v; __builtin_memcpy(&v, &a, 16u); v = _mm_ceil_ps(v); ms_f32x4 r; __builtin_memcpy(&r, &v, 16u); return r; }\n" as u8*);
  cw.w("static inline ms_f32x4 ms_hw_f32x4_trunc(ms_f32x4 a) { __m128 v; __builtin_memcpy(&v, &a, 16u); v = _mm_round_ps(v, _MM_FROUND_TO_ZERO | _MM_FROUND_NO_EXC); ms_f32x4 r; __builtin_memcpy(&r, &v, 16u); return r; }\n" as u8*);
  cw.w("static inline ms_f32x4 ms_hw_f32x4_nearest(ms_f32x4 a) { __m128 v; __builtin_memcpy(&v, &a, 16u); v = _mm_round_ps(v, _MM_FROUND_TO_NEAREST_INT | _MM_FROUND_NO_EXC); ms_f32x4 r; __builtin_memcpy(&r, &v, 16u); return r; }\n" as u8*);
  cw.w("static inline ms_f64x2 ms_hw_f64x2_floor(ms_f64x2 a) { __m128d v; __builtin_memcpy(&v, &a, 16u); v = _mm_floor_pd(v); ms_f64x2 r; __builtin_memcpy(&r, &v, 16u); return r; }\n" as u8*);
  cw.w("static inline ms_f64x2 ms_hw_f64x2_ceil(ms_f64x2 a) { __m128d v; __builtin_memcpy(&v, &a, 16u); v = _mm_ceil_pd(v); ms_f64x2 r; __builtin_memcpy(&r, &v, 16u); return r; }\n" as u8*);
  cw.w("static inline ms_f64x2 ms_hw_f64x2_trunc(ms_f64x2 a) { __m128d v; __builtin_memcpy(&v, &a, 16u); v = _mm_round_pd(v, _MM_FROUND_TO_ZERO | _MM_FROUND_NO_EXC); ms_f64x2 r; __builtin_memcpy(&r, &v, 16u); return r; }\n" as u8*);
  cw.w("static inline ms_f64x2 ms_hw_f64x2_nearest(ms_f64x2 a) { __m128d v; __builtin_memcpy(&v, &a, 16u); v = _mm_round_pd(v, _MM_FROUND_TO_NEAREST_INT | _MM_FROUND_NO_EXC); ms_f64x2 r; __builtin_memcpy(&r, &v, 16u); return r; }\n" as u8*);
  cw.w("static inline ms_i32x4 ms_hw_i32x4_min_s(ms_i32x4 a, ms_i32x4 b) { __m128i va, vb; __builtin_memcpy(&va, &a, 16u); __builtin_memcpy(&vb, &b, 16u); va = _mm_min_epi32(va, vb); ms_i32x4 r; __builtin_memcpy(&r, &va, 16u); return r; }\n" as u8*);
  cw.w("static inline ms_i32x4 ms_hw_i32x4_max_s(ms_i32x4 a, ms_i32x4 b) { __m128i va, vb; __builtin_memcpy(&va, &a, 16u); __builtin_memcpy(&vb, &b, 16u); va = _mm_max_epi32(va, vb); ms_i32x4 r; __builtin_memcpy(&r, &va, 16u); return r; }\n" as u8*);
  cw.w("#undef ms_f32x4_floor\n#define ms_f32x4_floor ms_hw_f32x4_floor\n" as u8*);
  cw.w("#undef ms_f32x4_ceil\n#define ms_f32x4_ceil ms_hw_f32x4_ceil\n" as u8*);
  cw.w("#undef ms_f32x4_trunc\n#define ms_f32x4_trunc ms_hw_f32x4_trunc\n" as u8*);
  cw.w("#undef ms_f32x4_nearest\n#define ms_f32x4_nearest ms_hw_f32x4_nearest\n" as u8*);
  cw.w("#undef ms_f64x2_floor\n#define ms_f64x2_floor ms_hw_f64x2_floor\n" as u8*);
  cw.w("#undef ms_f64x2_ceil\n#define ms_f64x2_ceil ms_hw_f64x2_ceil\n" as u8*);
  cw.w("#undef ms_f64x2_trunc\n#define ms_f64x2_trunc ms_hw_f64x2_trunc\n" as u8*);
  cw.w("#undef ms_f64x2_nearest\n#define ms_f64x2_nearest ms_hw_f64x2_nearest\n" as u8*);
  cw.w("#undef ms_i32x4_min_s\n#define ms_i32x4_min_s ms_hw_i32x4_min_s\n" as u8*);
  cw.w("#undef ms_i32x4_max_s\n#define ms_i32x4_max_s ms_hw_i32x4_max_s\n#endif\n" as u8*);
  cw.w("#endif\n\n" as u8*);
  if (sharedMode) {
    cw.w("#ifndef MS_SHARED_LIB\n#define MS_SHARED_LIB 1\n#endif\n" as u8*);
    cw.w("#if defined(__GNUC__) || defined(__clang__)\n#define MS_EXPORT_SYM __attribute__((visibility(\"default\")))\n" as u8*);
    cw.w("#elif defined(_WIN32)\n#define MS_EXPORT_SYM __declspec(dllexport)\n" as u8*);
    cw.w("#else\n#define MS_EXPORT_SYM\n#endif\n\n" as u8*);
  }
  cw.emitStructLayouts();
  cw.emitGcTypeTable();

  // Forward declarations for all functions
  for (let i = 0; i < mod.fnCount; i += 1) {
    let f = mod.getFunc(i);
    if (f.linkage == LINK_IMPORT && (f.fnFlags & FN_FLAG_VARIADIC) != 0) {
      let sPtr = f.impSymPtr if f.impSymLen > 0 else f.namePtr;
      let sLen = f.impSymLen if f.impSymLen > 0 else f.nameLen;
      let isStd =
        (sLen == 8 && bytesSliceEqual(sPtr, 8, "snprintf" as usize, 8)) ||
        (sLen == 7 && bytesSliceEqual(sPtr, 7, "sprintf" as usize, 7)) ||
        (sLen == 6 && bytesSliceEqual(sPtr, 6, "printf" as usize, 6)) ||
        (sLen == 7 && bytesSliceEqual(sPtr, 7, "fprintf" as usize, 7)) ||
        (sLen == 6 && bytesSliceEqual(sPtr, 6, "sscanf" as usize, 6));
      if (!isStd) {
        cw.w("extern " as u8*);
        cw.w(mirCTypeStr(mod, f.retTy));
        cw.wb(32);
        unsafe { cw.out.writeBytes(sPtr as u8*, sLen as isize); }
        cw.w("(...);\n" as u8*);
      }
      continue;
    }
    cw.emitFuncAbiAttrs(f, true);
    cw.emitFuncSig(f, f.linkage != LINK_EXPORT);
    if (f.linkNameLen > 0) {
      cw.w(" __asm__(\"" as u8*);
      unsafe { cw.out.writeBytes(f.linkNamePtr as u8*, f.linkNameLen as isize); }
      cw.w("\")" as u8*);
    }
    cw.w(";\n" as u8*);
  }
  cw.w("static int32_t __ms_call_indirect1(int32_t fnIdx, int32_t a0);\n" as u8*);
  cw.w("static int32_t __ms_call_indirect_range(int32_t fnIdx, int32_t lo, int32_t hi, int32_t ctx);\n\n" as u8*);

  cw.emitFnTableAndThreadPool();
  cw.emitOpenWorldVtables();
  cw.emitGlobalsAndData();

  // Import stubs
  for (let i = 0; i < mod.fnCount; i += 1) {
    let f = mod.getFunc(i);
    if (f.linkage == LINK_IMPORT && (f.fnFlags & FN_FLAG_VARIADIC) == 0) cw.emitImportStub(f);
  }
  cw.emitIndirectDispatchers();

  // Defined function bodies
  for (let i = 0; i < mod.fnCount; i += 1) {
    let f = mod.getFunc(i);
    if (f.linkage != LINK_IMPORT) cw.emitFunctionBody(f);
  }

  cw.emitSharedLibCtor();
  cw.emitFreestandingExports();
  cw.emitTestMain();
  return out;
}

export function emitC23Mir(mod: MirModule): ByteBuffer {
  return emitC23MirInternal(mod, false);
}

export function emitC23MirShared(mod: MirModule): ByteBuffer {
  return emitC23MirInternal(mod, true);
}

function c23SplitFnv1a64(ptr: usize, len: isize): u64 {
  unsafe { let raw = ptr as u8*;
  let h: u64 = 0xcbf29ce484222325 as u64;
  for (let i: isize = 0; i < len; i += 1) {
    h = h ^ (raw[i] as u64);
    h = h * (0x100000001b3 as u64);
  }
  return h; }
}

function c23SplitFnv1a32(ptr: usize, len: i32): u32 {
  unsafe { let raw = ptr as u8*;
  let h: u32 = 0x811c9dc5 as u32;
  for (let i: i32 = 0; i < len; i += 1) {
    h = h ^ (raw[i] as u32);
    h = h * (0x01000193 as u32);
  }
  return h; }
}

function c23SplitWriteHex64(out: ByteBuffer, v: u64): void {
  let hex = "0123456789abcdef" as u8*;
  for (let i: i32 = 0; i < 16; i += 1) {
    let shift = ((15 - i) * 4) as u64;
    let nib = ((v >> shift) & (0xf as u64)) as i32;
    unsafe { out.writeByte(hex[nib]); }
  }
}

function c23SplitEnsureDir(dir: String): bool {
  if (!dir.isValid() || dir.len <= 0) return false;
  let k = pathKind(dir.data as usize, dir.len as usize);
  if (k == FileKind.Directory) return true;
  if (k >= 0) return false;
  let i: isize = 1;
  while (i < dir.len) {
    unsafe { if ((dir.data[i] as i32) == '/') {
      let pref = dir.slice(0, i);
      let pk = pathKind(pref.data as usize, pref.len as usize);
      if (pk < 0) {
        let rc = makeDirectory(pref.data as usize, pref.len as usize);
        if (rc < 0 && pathKind(pref.data as usize, pref.len as usize) != FileKind.Directory) return false;
      } else if (pk != FileKind.Directory) {
        return false;
      }
    } }
    i += 1;
  }
  let rcFinal = makeDirectory(dir.data as usize, dir.len as usize);
  if (rcFinal < 0 && pathKind(dir.data as usize, dir.len as usize) != FileKind.Directory) return false;
  return true;
}

function c23SplitJoinPath(dir: String, fileName: String): String {
  unsafe { let needSlash: isize = 1 if (dir.len > 0 && (dir.data[dir.len - 1] as i32) != '/') else 0;
  let total = dir.len + needSlash + fileName.len;
  let buf = alloc((total + 1) as usize) as u8*;
  for (let i: isize = 0; i < dir.len; i += 1) buf[i] = dir.data[i];
  if (needSlash != 0) buf[dir.len] = '/' as u8;
  for (let i: isize = 0; i < fileName.len; i += 1) buf[dir.len + needSlash + i] = fileName.data[i];
  buf[total] = 0 as u8;
  return String.fromBytes(buf, total); }
}

// Rewrites top-level non-inline `static <decl>[ = <init>];` lines into
// `#ifdef MS_SPLIT_RUNTIME ... #else extern ...; #endif` so all split TUs share
// a single definition of the runtime state globals while keeping inline helpers intact.
function c23SplitTransformHeaderPreamble(dst: ByteBuffer, src: ByteBuffer): void {
  let data = src.data as u8*;
  let total = src.len;
  let pos: isize = 0;
  while (pos < total) {
    let lineStart = pos;
    unsafe { while (pos < total && (data[pos] as i32) != 10) pos += 1; }
    let lineLen = pos - lineStart;
    let hasNl = pos < total;
    if (hasNl) pos += 1;

    let isTopStaticData = false;
    if (
      lineLen > 7 &&
      bytesSliceEqual((data as usize) + (lineStart as usize), 7, "static " as usize, 7)
    ) {
      let restStart = lineStart + 7;
      let restLen = lineLen - 7;
      let isInline = restLen >= 7 && bytesSliceEqual((data as usize) + (restStart as usize), 7, "inline " as usize, 7);
      unsafe { let endsSemi = (data[lineStart + lineLen - 1] as i32) == ';';
      if (!isInline && endsSemi) {
        isTopStaticData = true;
      } }
    }

    if (!isTopStaticData) {
      unsafe { dst.writeBytes(((data as usize) + (lineStart as usize)) as u8*, lineLen); }
      if (hasNl) dst.writeByte(10);
      continue;
    }

    let restStart = lineStart + 7;
    let restLen = lineLen - 7;
    dst.writeString("#ifdef MS_SPLIT_RUNTIME\n" as u8*);
    unsafe { dst.writeBytes(((data as usize) + (restStart as usize)) as u8*, restLen); }
    dst.writeString("\n#else\nextern " as u8*);

    // Strip optional `_Alignas(...) ` prefix and ` = <init>` suffix for valid C23 `extern`.
    let extStart = restStart;
    let extEnd = lineStart + lineLen - 1; // before ';'
    if (
      extEnd - extStart > 10 &&
      bytesSliceEqual((data as usize) + (extStart as usize), 9, "_Alignas(" as usize, 9)
    ) {
      let p = extStart + 9;
      unsafe { while (p < extEnd && (data[p] as i32) != ')') p += 1; }
      if (p < extEnd) {
        p += 1;
        unsafe { while (p < extEnd && (data[p] as i32) == ' ') p += 1; }
        extStart = p;
      }
    }
    let eqPos = extStart;
    unsafe { while (eqPos < extEnd && (data[eqPos] as i32) != '=') eqPos += 1; }
    let declEnd = eqPos;
    unsafe { while (declEnd > extStart && (data[declEnd - 1] as i32) == ' ') declEnd -= 1;
    dst.writeBytes(((data as usize) + (extStart as usize)) as u8*, declEnd - extStart); }
    dst.writeString(";\n#endif\n" as u8*);
  }
}

export function emitC23MirSplit(mod: MirModule, outDir: String): i32 {
  if (!c23SplitEnsureDir(outDir)) return -1;

  let usesThreads = false;
  let defCount: i32 = 0;
  for (let i = 0; i < mod.fnCount; i += 1) {
    let f = mod.getFunc(i);
    if (f.linkage == LINK_IMPORT) continue;
    defCount += 1;
    for (let bi = 0; bi < f.blkCount; bi += 1) {
      unsafe { let ii = f.blkFirstInst[bi];
      while (ii >= 0) {
        if ((f.instOp[ii] as i32) == MIR_OP_BUILTIN) {
          let bid = f.instExtra[ii];
          if (
            bid == BUILTIN_THREAD_SPAWN ||
            bid == BUILTIN_THREAD_JOIN ||
            bid == BUILTIN_ATOMIC_WAIT ||
            bid == BUILTIN_ATOMIC_WAIT64
          ) {
            usesThreads = true;
            break;
          }
        }
        ii = f.instNext[ii];
      } }
      if (usesThreads) break;
    }
  }

  let stackBase = (mod.dataLen + 15) & ~15;
  if (stackBase < 65536) stackBase = 65536;
  let stackLimit = stackBase + 262144;
  let bumpStart = (stackLimit + 32 * 65536) if usesThreads else stackLimit;
  let minPages = (bumpStart + 65535) / 65536;
  if (minPages < 16) minPages = 16;

  // Deterministic power-of-two bucket count so adding/removing a function
  // leaves unchanged buckets byte-for-byte identical.
  let numBuckets: i32 = 1;
  if (defCount > 2048) numBuckets = 64;
  else if (defCount > 512) numBuckets = 32;
  else if (defCount > 32) numBuckets = 16;
  let bucketMask = (numBuckets - 1) as u32;

  let fnTableLen = 0;
  for (let i = 0; i < mod.fnCount; i += 1) {
    let f = mod.getFunc(i);
    if (f.id + 1 > fnTableLen) fnTableLen = f.id + 1;
  }
  if (fnTableLen <= 0) fnTableLen = 1;

  // 1. Build ms_common.h
  let rawPre = new ByteBuffer(8192);
  let preWriter = new C23MirWriter(rawPre, mod);
  preWriter.splitMode = true;
  preWriter.emitPreamble(stackBase, stackLimit, bumpStart, minPages);

  let hdr = new ByteBuffer(16384);
  hdr.writeString("#pragma once\n" as u8*);
  c23SplitTransformHeaderPreamble(hdr, rawPre);

  let hc = new C23MirWriter(hdr, mod);
  hc.splitMode = true;
  hc.emitStructLayouts();
  hc.emitGcTypeTable();
  hc.w("extern bool __ms_inited;\nvoid __ms_init(void);\n" as u8*);
  for (let i = 0; i < mod.globalCount; i += 1) {
    hc.w("extern " as u8*);
    unsafe { hc.w(mirCTypeStr(mod, mod.globalTy[i])); }
    hc.wb(32);
    hc.wGlob(i);
    hc.w(";\n" as u8*);
  }
  hc.w("#define MS_FN_TABLE_LEN " as u8*);
  hc.wi(fnTableLen);
  hc.w("u\nextern void (*const __ms_fn_table[MS_FN_TABLE_LEN])(void);\n\n" as u8*);
  for (let i = 0; i < mod.fnCount; i += 1) {
    let f = mod.getFunc(i);
    hc.emitFuncSig(f, false);
    hc.w(";\n" as u8*);
  }
  hc.w("int32_t __ms_call_indirect1(int32_t fnIdx, int32_t a0);\n" as u8*);
  hc.w("int32_t __ms_call_indirect_range(int32_t fnIdx, int32_t lo, int32_t hi, int32_t ctx);\n" as u8*);

  let hdrPath = c23SplitJoinPath(outDir, "ms_common.h");
  if (writeFile(hdrPath.data as usize, hdrPath.len as usize, hdr.data as usize, hdr.len as usize) < 0) {
    return -1;
  }

  let manifest = new ByteBuffer(1024);
  manifest.writeString("# ms_common.h " as u8*);
  c23SplitWriteHex64(manifest, c23SplitFnv1a64(hdr.data as usize, hdr.len));
  manifest.writeByte(10);

  // 2. Build unit_runtime.c (single definition of runtime state, globals, init, stubs, dispatchers, main)
  let rt = new ByteBuffer(8192);
  rt.writeString("#define MS_SPLIT_RUNTIME 1\n#include \"ms_common.h\"\n\n" as u8*);
  let rw = new C23MirWriter(rt, mod);
  rw.splitMode = true;
  rw.emitFnTableAndThreadPool();
  emitC23ThreadPool(rt);
  rw.emitGlobalsAndData();
  for (let i = 0; i < mod.fnCount; i += 1) {
    let f = mod.getFunc(i);
    if (f.linkage == LINK_IMPORT) rw.emitImportStub(f);
  }
  rw.emitIndirectDispatchers();
  rw.emitFreestandingExports();
  rw.emitTestMain();

  let rtPath = c23SplitJoinPath(outDir, "unit_runtime.c");
  if (writeFile(rtPath.data as usize, rtPath.len as usize, rt.data as usize, rt.len as usize) < 0) {
    return -1;
  }
  manifest.writeString("unit_runtime.c " as u8*);
  c23SplitWriteHex64(manifest, c23SplitFnv1a64(rt.data as usize, rt.len));
  manifest.writeByte(10);

  // 3. Emit bucketed unit_<N>.c files (skipping empty buckets)
  unsafe { let fnBucket = alloc(((mod.fnCount + 1) as usize) * 4) as i32*;
  let bucketCount = alloc((numBuckets as usize) * 4) as i32*;
  for (let b = 0; b < numBuckets; b += 1) bucketCount[b] = 0;
  for (let i = 0; i < mod.fnCount; i += 1) {
    let f = mod.getFunc(i);
    if (f.linkage == LINK_IMPORT) {
      fnBucket[i] = -1;
      continue;
    }
    let bh = (c23SplitFnv1a32(f.namePtr, f.nameLen) & bucketMask) as i32;
    fnBucket[i] = bh;
    bucketCount[bh] = bucketCount[bh] + 1;
  }

  for (let b = 0; b < numBuckets; b += 1) {
    if (bucketCount[b] <= 0) continue;
    let ub = new ByteBuffer(8192);
    ub.writeString("#include \"ms_common.h\"\n\n" as u8*);
    let uw = new C23MirWriter(ub, mod);
    uw.splitMode = true;
    for (let i = 0; i < mod.fnCount; i += 1) {
      if (fnBucket[i] == b) {
        uw.emitFunctionBody(mod.getFunc(i));
      }
    }
    let nameBuf = new ByteBuffer(32);
    nameBuf.writeString("unit_" as u8*);
    nameBuf.writeDecimalI32(b);
    nameBuf.writeString(".c" as u8*);
    let uName = nameBuf.toView();
    let uPath = c23SplitJoinPath(outDir, uName);
    if (writeFile(uPath.data as usize, uPath.len as usize, ub.data as usize, ub.len as usize) < 0) {
      return -1;
    }
    manifest.writeView(uName);
    manifest.writeByte(32);
    c23SplitWriteHex64(manifest, c23SplitFnv1a64(ub.data as usize, ub.len));
    manifest.writeByte(10);
  } }

  let manPath = c23SplitJoinPath(outDir, "manifest.txt");
  if (writeFile(manPath.data as usize, manPath.len as usize, manifest.data as usize, manifest.len as usize) < 0) {
    return -1;
  }
  return 0;
}

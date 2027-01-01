// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct Canonical SoA Structured SSA MIR -> WebAssembly binary emitter.
// Zero generics; Stage-0 compatible. Supports:
//   - LINK_IMPORT reordering (all imports before defined functions)
//   - Type section deduplication
//   - Zero-memory scalar STACK_SLOT promotion
//   - Straight-line fast path for single-block functions
//   - br_table dispatch (N <= 128) and O(log N)-depth binary split (N > 128)
//   - Parallel-copy temps for cyclic SSA block-parameter edges
//   - Shadow stack (__sp) & bump heap (__bump) with memory.grow
//   - Full scalar/float/cast/memory/atomic/SIMD/math builtin coverage
import {
  alloc,
  scratchAlloc,
  scratchAllocPool,
  scratchMark,
  scratchMarkPool,
  scratchReset,
  scratchResetPool,
} from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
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
  BUILTIN_INW,
  BUILTIN_IO_BARRIER,
  BUILTIN_MIR_SP_RESTORE,
  BUILTIN_LOCAL_ID_X,
  BUILTIN_LOCAL_ID_Y,
  BUILTIN_LOCAL_ID_Z,
  BUILTIN_MIR_SP_SAVE,
  BUILTIN_NUM_WORKGROUPS_X,
  BUILTIN_NUM_WORKGROUPS_Y,
  BUILTIN_NUM_WORKGROUPS_Z,
  BUILTIN_POPCNT32,
  BUILTIN_POPCNT64,
  BUILTIN_RDMSR,
  BUILTIN_RDTSC,
  BUILTIN_READ_CR2,
  BUILTIN_READ_CR3,
  BUILTIN_ROTL32,
  BUILTIN_ROTL64,
  BUILTIN_ROTR32,
  BUILTIN_ROTR64,
  BUILTIN_SETJMP,
  BUILTIN_LONGJMP,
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
} from "../ir/types";
import {
  AS_THREAD_LOCAL,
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
  FN_FLAG_VARIADIC,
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
  SG_BALLOT,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
  TERM_SWITCH,
  TERM_UNREACHABLE,
  TY_MIR_F32,
  TY_MIR_F32X4,
  TY_MIR_F32X8,
  TY_MIR_F64,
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
  mirVecTyIs256,
  instIsVolatile,
  instOvfMode,
  OVF_TRAP,
} from "../ir/mir-types";
import { emitI32, emitI64, emitName, emitSection, emitU32 } from "./encode";
import { getEmitSharedMemory, getEmitWasmNames, getWasmTailCall, isFlat64 } from "./config";
import { getStackAlignment } from "../passes/alloc-config";
import { mirAnalyzeFunc, mirDominates } from "../ir/mir-cfg";

const WT_I32: i32 = 0x7f;
const WT_I64: i32 = 0x7e;
const WT_F32: i32 = 0x7d;
const WT_F64: i32 = 0x7c;
const WT_V128: i32 = 0x7b;

function mirWasmValType(mod: MirModule, ty: i32): i32 {
  if (ty <= 0 || ty >= mod.tyCount) return WT_I32;
  unsafe { let k = mod.tyKind[ty];
  if (k == MIR_TY_F64) return WT_F64;
  if (k == MIR_TY_F32) return WT_F32;
  if (k == MIR_TY_VEC) return WT_V128;
  if (k == MIR_TY_INT && mod.tyBits[ty] == 64) return WT_I64;
  if (k == MIR_TY_BV && mod.tyBits[ty] > 32) return WT_I64;
  if (k == MIR_TY_PTR && isFlat64()) return WT_I64; }
  return WT_I32;
}

// Returns positive byte for primitive valtypes, or -(gcTypeIdx + 1) for `(ref null $t)`.
function mirWasmValTypeCode(mod: MirModule, structToGcTypeIdx: i32*, ty: i32): i32 {
  unsafe { if (ty > 0 && ty < mod.tyCount && mod.tyKind[ty] == MIR_TY_GCREF) {
    let sIdx = mod.tyExtraStart[ty];
    if ((structToGcTypeIdx as usize) != 0 && sIdx >= 0 && sIdx < mod.structCount) {
      let gcIdx = structToGcTypeIdx[sIdx];
      if (gcIdx >= 0) return -(gcIdx + 1);
    }
  } }
  return mirWasmValType(mod, ty);
}

function emitWasmValTypeCode(out: ByteBuffer, wtCode: i32): void {
  if (wtCode < 0) {
    out.writeByte(0x63); // (ref null $t)
    emitI32(out, -(wtCode + 1));
  } else {
    out.writeByte(wtCode);
  }
}

function mirIsI64(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe { let k = mod.tyKind[ty];
  return (k == MIR_TY_INT && mod.tyBits[ty] == 64) || (k == MIR_TY_BV && mod.tyBits[ty] > 32) || (k == MIR_TY_PTR && isFlat64()); }
}

function mirIsF32(mod: MirModule, ty: i32): bool {
  unsafe { return ty >= 0 && ty < mod.tyCount && mod.tyKind[ty] == MIR_TY_F32; }
}

function mirIsF64(mod: MirModule, ty: i32): bool {
  unsafe { return ty >= 0 && ty < mod.tyCount && mod.tyKind[ty] == MIR_TY_F64; }
}

function mirIsVec256(mod: MirModule, ty: i32): bool {
  if (mirVecTyIs256(ty)) return true;
  unsafe { return ty >= 0 && ty < mod.tyCount && mod.tyKind[ty] == MIR_TY_VEC && mod.tyBits[ty] == 256; }
}

function mirIsVec(mod: MirModule, ty: i32): bool {
  unsafe { return ty >= 0 && ty < mod.tyCount && mod.tyKind[ty] == MIR_TY_VEC; }
}

function mirIsNarrowSigned(mod: MirModule, ty: i32): i32 {
  if (ty < 0 || ty >= mod.tyCount) return 0;
  unsafe { if (mod.tyKind[ty] != MIR_TY_INT) return 0;
  let b = mod.tyBits[ty];
  if (b == 8) return 1 if mod.tyLenOrRank[ty] != 0 else -1;
  if (b == 16) return 2 if mod.tyLenOrRank[ty] != 0 else -2; }
  return 0;
}

function mirTypeByteSize(mod: MirModule, ty: i32): i32 {
  if (ty <= 0 || ty >= mod.tyCount) return 4;
  unsafe { let k = mod.tyKind[ty];
  if (k == MIR_TY_BOOL) return 1;
  if (k == MIR_TY_INT) return (mod.tyBits[ty] + 7) >> 3;
  if (k == MIR_TY_BV) return 8 if mod.tyBits[ty] > 32 else 4;
  if (k == MIR_TY_F32) return 4;
  if (k == MIR_TY_F64) return 8;
  if (k == MIR_TY_VEC) return 32 if (mirVecTyIs256(ty) || mod.tyBits[ty] == 256) else 16;
  if (k == MIR_TY_PTR) return 8 if isFlat64() else 4; }
  return 4;
}

function mirIsSignedInt(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return true;
  unsafe { if (mod.tyKind[ty] == MIR_TY_INT) return mod.tyLenOrRank[ty] != 0;
  if (mod.tyKind[ty] == MIR_TY_BV) return false;
  if (mod.tyKind[ty] == MIR_TY_BOOL) return false;
  if (mod.tyKind[ty] == MIR_TY_PTR) return false; }
  return true;
}

function emitF64ConstBits(b: ByteBuffer, bits: i64): void {
  b.writeByte(0x44);
  b.writeF64(bitsToF64(bits));
}

function emitF32ConstBits(b: ByteBuffer, bits: i64): void {
  b.writeByte(0x43);
  b.writeF32(bitsToF64(bits));
}

function bytesStartsWith(hPtr: usize, hLen: i32, pPtr: usize, pLen: i32): bool {
  if (hLen < pLen) return false;
  unsafe { let hb = hPtr as u8*;
  let pb = pPtr as u8*;
  for (let i = 0; i < pLen; i += 1) {
    if (hb[i] != pb[i]) return false;
  } }
  return true;
}

function bytesEquals(aPtr: usize, aLen: i32, bPtr: usize, bLen: i32): bool {
  if (aLen != bLen) return false;
  unsafe { let ab = aPtr as u8*;
  let bb = bPtr as u8*;
  for (let i = 0; i < aLen; i += 1) {
    if (ab[i] != bb[i]) return false;
  } }
  return true;
}

function bytesEndsWith(hPtr: usize, hLen: i32, sPtr: usize, sLen: i32): bool {
  if (hLen < sLen) return false;
  let off = hLen - sLen;
  unsafe { let hb = hPtr as u8*;
  let sb = sPtr as u8*;
  for (let i = 0; i < sLen; i += 1) {
    if (hb[off + i] != sb[i]) return false;
  } }
  return true;
}

function isMirPoolInternalFn(f: MirFunc, idx: i32, allocMirIdx: i32): bool {
  if (idx == allocMirIdx) return true;
  let np = f.namePtr;
  let nl = f.nameLen;
  return (
    bytesEquals(np, nl, "scratchAlloc" as usize, 12) ||
    bytesEquals(np, nl, "scratchAllocPool" as usize, 16) ||
    bytesEquals(np, nl, "scratchAllocPoolUninit" as usize, 22) ||
    bytesEquals(np, nl, "scratchAllocUninit" as usize, 18) ||
    bytesEquals(np, nl, "allocUninit" as usize, 11) ||
    bytesEndsWith(np, nl, "poolAllocSlow" as usize, 13) ||
    bytesEndsWith(np, nl, "poolCreate" as usize, 10) ||
    bytesEndsWith(np, nl, "getScratchPool" as usize, 14)
  );
}

function bytesContains(hPtr: usize, hLen: i32, nPtr: usize, nLen: i32): bool {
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

// ─── Zero-generic WASM Function Signature Interner ───────────────────────────
function growI32Scratch(old: i32*, count: i32, newCap: i32): i32* {
  unsafe { let n = scratchAlloc((newCap as usize) * 4) as i32*;
  for (let i = 0; i < count; i += 1) n[i] = old[i];
  return n; }
}

function newScratchBufPool1(cap: isize): ByteBuffer {
  let b = new ByteBuffer(1);
  b.initWithPool(cap, 2);
  return b;
}

class MirSigTable {
  sigBuf: ByteBuffer;
  tmpBuf: ByteBuffer;
  offs: i32*;
  lens: i32*;
  count: i32;
  cap: i32;

  constructor() {
    this.sigBuf = newScratchBufPool1(256);
    this.tmpBuf = newScratchBufPool1(64);
    this.cap = 32;
    this.count = 0;
    unsafe { this.offs = scratchAllocPool(1, 32 * 4) as i32*;
    this.lens = scratchAllocPool(1, 32 * 4) as i32*; }
  }

  private ensureCap(need: i32): void {
    if (need <= this.cap) return;
    let nc = this.cap * 2;
    while (nc < need) nc = nc * 2;
    unsafe { let no = scratchAllocPool(1, (nc as usize) * 4) as i32*;
    let nl = scratchAllocPool(1, (nc as usize) * 4) as i32*;
    for (let i = 0; i < this.count; i += 1) {
      no[i] = this.offs[i];
      nl[i] = this.lens[i];
    }
    this.offs = no;
    this.lens = nl; }
    this.cap = nc;
  }

  internFunc(mod: MirModule, fn: MirFunc, structToGcTypeIdx: i32*): i32 {
    let t = this.tmpBuf;
    t.clear();
    t.writeByte(0x60);
    emitU32(t, fn.paramCount);
    for (let i = 0; i < fn.paramCount; i += 1) {
      unsafe { let pTy = fn.valTy[fn.paramValStart + i];
      emitWasmValTypeCode(t, mirWasmValTypeCode(mod, structToGcTypeIdx, pTy)); }
    }
    unsafe { if (fn.retTy == TY_MIR_VOID || mod.tyKind[fn.retTy] == MIR_TY_VOID) {
      emitU32(t, 0);
    } else {
      emitU32(t, 1);
      emitWasmValTypeCode(t, mirWasmValTypeCode(mod, structToGcTypeIdx, fn.retTy));
    } }
    let tl = t.len as i32;
    let td = t.data;
    let sd = this.sigBuf.data;
    for (let i = 0; i < this.count; i += 1) {
      unsafe { if (this.lens[i] == tl) {
        let off = this.offs[i];
        let eq = true;
        for (let j = 0; j < tl; j += 1) {
          if (sd[off + j] != td[j]) { eq = false; break; }
        }
        if (eq) return i;
      } }
    }
    this.ensureCap(this.count + 1);
    let idx = this.count;
    unsafe { this.offs[idx] = this.sigBuf.len as i32;
    this.lens[idx] = tl; }
    this.sigBuf.writeBytes(td, tl);
    this.count = idx + 1;
    return idx;
  }

  internFuncSkipFirst(mod: MirModule, fn: MirFunc, structToGcTypeIdx: i32*): i32 {
    let t = this.tmpBuf;
    t.clear();
    t.writeByte(0x60);
    emitU32(t, fn.paramCount - 1);
    for (let i = 1; i < fn.paramCount; i += 1) {
      unsafe { let pTy = fn.valTy[fn.paramValStart + i];
      emitWasmValTypeCode(t, mirWasmValTypeCode(mod, structToGcTypeIdx, pTy)); }
    }
    unsafe { if (fn.retTy == TY_MIR_VOID || mod.tyKind[fn.retTy] == MIR_TY_VOID) {
      emitU32(t, 0);
    } else {
      emitU32(t, 1);
      emitWasmValTypeCode(t, mirWasmValTypeCode(mod, structToGcTypeIdx, fn.retTy));
    } }
    let tl = t.len as i32;
    let td = t.data;
    let sd = this.sigBuf.data;
    for (let i = 0; i < this.count; i += 1) {
      unsafe { if (this.lens[i] == tl) {
        let off = this.offs[i];
        let eq = true;
        for (let j = 0; j < tl; j += 1) {
          if (sd[off + j] != td[j]) { eq = false; break; }
        }
        if (eq) return i;
      } }
    }
    this.ensureCap(this.count + 1);
    let idx = this.count;
    unsafe { this.offs[idx] = this.sigBuf.len as i32;
    this.lens[idx] = tl; }
    this.sigBuf.writeBytes(td, tl);
    this.count = idx + 1;
    return idx;
  }

  internI32Sig(paramCount: i32): i32 {
    let t = this.tmpBuf;
    t.clear();
    t.writeByte(0x60);
    emitU32(t, paramCount);
    for (let i = 0; i < paramCount; i += 1) t.writeByte(WT_I32);
    emitU32(t, 1);
    t.writeByte(WT_I32);
    let tl = t.len as i32;
    let td = t.data;
    let sd = this.sigBuf.data;
    for (let i = 0; i < this.count; i += 1) {
      unsafe { if (this.lens[i] == tl) {
        let off = this.offs[i];
        let eq = true;
        for (let j = 0; j < tl; j += 1) {
          if (sd[off + j] != td[j]) { eq = false; break; }
        }
        if (eq) return i;
      } }
    }
    this.ensureCap(this.count + 1);
    let idx = this.count;
    unsafe { this.offs[idx] = this.sigBuf.len as i32;
    this.lens[idx] = tl; }
    this.sigBuf.writeBytes(td, tl);
    this.count = idx + 1;
    return idx;
  }

  internCall1Sig(): i32 {
    let t = this.tmpBuf;
    t.clear();
    t.writeByte(0x60);
    emitU32(t, 1);
    t.writeByte(WT_I64 if isFlat64() else WT_I32);
    emitU32(t, 1);
    t.writeByte(WT_I32);
    let tl = t.len as i32;
    let td = t.data;
    let sd = this.sigBuf.data;
    for (let i = 0; i < this.count; i += 1) {
      unsafe { if (this.lens[i] == tl) {
        let off = this.offs[i];
        let eq = true;
        for (let j = 0; j < tl; j += 1) {
          if (sd[off + j] != td[j]) { eq = false; break; }
        }
        if (eq) return i;
      } }
    }
    this.ensureCap(this.count + 1);
    let idx = this.count;
    unsafe { this.offs[idx] = this.sigBuf.len as i32;
    this.lens[idx] = tl; }
    this.sigBuf.writeBytes(td, tl);
    this.count = idx + 1;
    return idx;
  }
}

// ─── Per-Function Codegen State ──────────────────────────────────────────────
function isSharedLinearGlobal(mod: MirModule, structToGcTypeIdx: i32*, sharedMem: bool, gIdx: i32): bool {
  if (!sharedMem || gIdx < 0 || gIdx >= mod.globalCount) return false;
  unsafe {
    if ((mod.globalAddrSpace[gIdx] as i32) == AS_THREAD_LOCAL) return false;
    let wtCode = mirWasmValTypeCode(mod, structToGcTypeIdx, mod.globalTy[gIdx]);
    return wtCode == WT_I32 || wtCode == WT_I64 || wtCode == WT_F32 || wtCode == WT_F64;
  }
}

class WasmMirFnCtx {
  mod: MirModule;
  fn: MirFunc;
  b: ByteBuffer;
  outBuf: ByteBuffer;
  fnMap: i32*;
  fnTypeIdx: i32*;
  bumpGlobalIdx: i32;
  spGlobalIdx: i32;
  spLimitGlobalIdx: i32;
  stackBase: i32;
  stackLimit: i32;
  bumpStart: i32;
  bumpMemAddr: i32;
  sharedMem: bool;
  sharedGlobalsBase: i32;
  sharedGlobalsInitFlagAddr: i32;
  hasNonZeroSharedGlobal: bool;
  spawnFnIdx: i32;
  tidFnIdx: i32;
  joinFnIdx: i32;
  allocFnIdx: i32;
  spillAllocFnIdx: i32;
  staticSlotCursor: i32*;
  wgMemBase: i32;
  typeCall1Idx: i32;
  typeCallRangeIdx: i32;
  fnHasRetSlot: u8*;
  structToGcTypeIdx: i32*;
  usesShadowStack: bool;

  // Value / slot local mappings
  valLocal: i32*;      // ValId -> WASM local index (-1 if none / promoted slot); lo 128b for 256-bit vecs
  valLocalHi: i32*;    // ValId -> WASM local index for hi 128b half of legalized 256-bit vecs
  slotPromoted: i32*;  // ValId -> WASM local index if STACK_SLOT promoted to scalar local, else -1
  valStacked: u8*;     // ValId -> 1 if forwarded on the WASM operand stack (no local allocated)
  locWts: i32*;
  locWtCap: i32;
  extraLocCount: i32;
  totalLocals: i32;

  // Scratch locals
  pcLocal: i32;
  savedSpLocal: i32;
  scrI32: i32;
  scrI32_2: i32;
  scrI64: i32;
  scrI64_2: i32;
  scrI64_3: i32;
  scrF32: i32;
  scrF64: i32;
  scrV128: i32;
  scrV128_2: i32;
  scrV128_3: i32;

  // Tail-call & debug line-map state
  tailCallEnabled: bool;
  emitLineMap: bool;
  lastLine: i32;
  declLine: i32;
  lineCount: i32;
  lineCap: i32;
  lineOffs: i32*;
  lineNums: i32*;
  lineCols: i32*;
  localsHeaderLen: i32;

  // Parallel copy temps (per WASM valtype bucket: 0=i32, 1=i64, 2=f32, 3=f64, 4=v128)
  pCopyBase: i32*;
  pCopyCount: i32;

  // Block dispatch nesting depth
  dispatchDepth: i32;

  // Structured control-flow (Beyond Relooper) state
  structDepth: i32;
  structIsMerge: u8*;
  structIsLoopHdr: u8*;
  structBlkDepth: i32*;
  structLoopDepth: i32*;
  mergeChildStart: i32*;
  mergeChildCount: i32*;
  mergeChildPool: i32*;

  constructor(
    mod: MirModule,
    fn: MirFunc,
    bodyBuf: ByteBuffer,
    outBuf: ByteBuffer,
    fnMap: i32*,
    fnTypeIdx: i32*,
    bumpGlobalIdx: i32,
    spGlobalIdx: i32,
    spLimitGlobalIdx: i32,
    stackBase: i32,
    stackLimit: i32,
    bumpStart: i32,
    bumpMemAddr: i32,
    sharedMem: bool,
    sharedGlobalsBase: i32,
    sharedGlobalsInitFlagAddr: i32,
    hasNonZeroSharedGlobal: bool,
    spawnFnIdx: i32,
    tidFnIdx: i32,
    joinFnIdx: i32,
    allocFnIdx: i32,
    spillAllocFnIdx: i32,
    staticSlotCursor: i32*,
    wgMemBase: i32,
    typeCall1Idx: i32,
    typeCallRangeIdx: i32,
    fnHasRetSlot: u8*,
    structToGcTypeIdx: i32*
  ) {
    this.mod = mod;
    this.fn = fn;
    this.b = bodyBuf;
    this.outBuf = outBuf;
    this.fnMap = fnMap;
    this.fnTypeIdx = fnTypeIdx;
    this.bumpGlobalIdx = bumpGlobalIdx;
    this.spGlobalIdx = spGlobalIdx;
    this.spLimitGlobalIdx = spLimitGlobalIdx;
    this.stackBase = stackBase;
    this.stackLimit = stackLimit;
    this.bumpStart = bumpStart;
    this.bumpMemAddr = bumpMemAddr;
    this.sharedMem = sharedMem;
    this.sharedGlobalsBase = sharedGlobalsBase;
    this.sharedGlobalsInitFlagAddr = sharedGlobalsInitFlagAddr;
    this.hasNonZeroSharedGlobal = hasNonZeroSharedGlobal;
    this.spawnFnIdx = spawnFnIdx;
    this.tidFnIdx = tidFnIdx;
    this.joinFnIdx = joinFnIdx;
    this.allocFnIdx = allocFnIdx;
    this.spillAllocFnIdx = spillAllocFnIdx;
    this.staticSlotCursor = staticSlotCursor;
    this.wgMemBase = wgMemBase;
    this.typeCall1Idx = typeCall1Idx;
    this.typeCallRangeIdx = typeCallRangeIdx;
    this.fnHasRetSlot = fnHasRetSlot;
    this.structToGcTypeIdx = structToGcTypeIdx;
    this.usesShadowStack = false;
    unsafe { this.valLocal = scratchAlloc(((fn.valCount + 1) as usize) * 4) as i32*;
    this.valLocalHi = scratchAlloc(((fn.valCount + 1) as usize) * 4) as i32*;
    this.slotPromoted = scratchAlloc(((fn.valCount + 1) as usize) * 4) as i32*; }
    for (let i = 0; i <= fn.valCount; i += 1) {
      unsafe { this.valLocal[i] = -1;
      this.valLocalHi[i] = -1;
      this.slotPromoted[i] = -1; }
    }
    this.valStacked = 0 as u8*;
    this.locWts = 0 as i32*;
    this.locWtCap = 0;
    this.extraLocCount = 0;
    this.totalLocals = fn.paramCount;
    this.pcLocal = -1;
    this.savedSpLocal = -1;
    this.scrI32 = -1;
    this.scrI32_2 = -1;
    this.scrI64 = -1;
    this.scrI64_2 = -1;
    this.scrI64_3 = -1;
    this.scrF32 = -1;
    this.scrF64 = -1;
    this.scrV128 = -1;
    this.scrV128_2 = -1;
    this.scrV128_3 = -1;
    this.tailCallEnabled = getWasmTailCall();
    this.emitLineMap = getEmitWasmNames();
    this.lastLine = -1;
    this.declLine = 0;
    this.lineCount = 0;
    this.lineCap = 0;
    this.lineOffs = 0 as i32*;
    this.lineNums = 0 as i32*;
    this.lineCols = 0 as i32*;
    this.localsHeaderLen = 0;
    unsafe { this.pCopyBase = scratchAlloc(5 * 4) as i32*;
    for (let i = 0; i < 5; i += 1) this.pCopyBase[i] = -1; }
    this.pCopyCount = 0;
    this.dispatchDepth = 0;
    this.structDepth = 0;
    this.structIsMerge = 0 as u8*;
    this.structIsLoopHdr = 0 as u8*;
    this.structBlkDepth = 0 as i32*;
    this.structLoopDepth = 0 as i32*;
    this.mergeChildStart = 0 as i32*;
    this.mergeChildCount = 0 as i32*;
    this.mergeChildPool = 0 as i32*;
  }

  private valTypeCode(ty: i32): i32 {
    return mirWasmValTypeCode(this.mod, this.structToGcTypeIdx, ty);
  }

  private isGcRefType(ty: i32): bool {
    unsafe { return ty > 0 && ty < this.mod.tyCount && this.mod.tyKind[ty] == MIR_TY_GCREF; }
  }

  private gcTypeIdxForType(ty: i32): i32 {
    unsafe { if (ty <= 0 || ty >= this.mod.tyCount || this.mod.tyKind[ty] != MIR_TY_GCREF) return -1;
    let sIdx = this.mod.tyExtraStart[ty];
    if ((this.structToGcTypeIdx as usize) == 0 || sIdx < 0 || sIdx >= this.mod.structCount) return -1;
    return this.structToGcTypeIdx[sIdx]; }
  }

  private allocLoc(wt: i32): i32 {
    let idx = this.extraLocCount;
    if (idx >= this.locWtCap) {
      let nc = this.locWtCap * 2 if this.locWtCap > 0 else 64;
      unsafe { let nl = scratchAlloc((nc as usize) * 4) as i32*;
      for (let i = 0; i < idx; i += 1) nl[i] = this.locWts[i];
      this.locWts = nl; }
      this.locWtCap = nc;
    }
    unsafe { this.locWts[idx] = wt; }
    this.extraLocCount = idx + 1;
    return this.fn.paramCount + idx;
  }

  private wtBucket(wt: i32): i32 {
    if (wt == WT_I64) return 1;
    if (wt == WT_F32) return 2;
    if (wt == WT_F64) return 3;
    if (wt == WT_V128) return 4;
    return 0;
  }

  private bucketWt(bk: i32): i32 {
    if (bk == 1) return WT_I64;
    if (bk == 2) return WT_F32;
    if (bk == 3) return WT_F64;
    if (bk == 4) return WT_V128;
    return WT_I32;
  }

  private localGet(idx: i32): void { this.b.writeByte(0x20); emitU32(this.b, idx); }
  private localSet(idx: i32): void { this.b.writeByte(0x21); emitU32(this.b, idx); }
  private localTee(idx: i32): void { this.b.writeByte(0x22); emitU32(this.b, idx); }
  private globalGet(idx: i32): void { this.b.writeByte(0x23); emitU32(this.b, idx); }
  private globalSet(idx: i32): void { this.b.writeByte(0x24); emitU32(this.b, idx); }
  private i32Const(v: i32): void { this.b.writeByte(0x41); emitI32(this.b, v); }
  private i64Const(v: i64): void { this.b.writeByte(0x42); emitI64(this.b, v); }
  private ptrConst(v: i32): void {
    if (isFlat64()) { this.b.writeByte(0x42); emitI64(this.b, v as i64); }
    else { this.b.writeByte(0x41); emitI32(this.b, v); }
  }
  private ptrAdd(): void { this.b.writeByte(0x7c if isFlat64() else 0x6a); }
  private ptrMul(): void { this.b.writeByte(0x7e if isFlat64() else 0x6c); }
  private ptrShl(): void { this.b.writeByte(0x86 if isFlat64() else 0x74); }
  private ptrShrU(): void { this.b.writeByte(0x88 if isFlat64() else 0x76); }
  private ptrGtU(): void { this.b.writeByte(0x56 if isFlat64() else 0x4b); }
  private ptrLeU(): void { this.b.writeByte(0x57 if isFlat64() else 0x4d); }
  private ptrLtS(): void { this.b.writeByte(0x53 if isFlat64() else 0x48); }
  private ptrAnd(): void { this.b.writeByte(0x83 if isFlat64() else 0x71); }
  private ptrEqz(): void { this.b.writeByte(0x50 if isFlat64() else 0x45); }
  private ptrConstFromI32Val(valId: i32): void {
    unsafe {
      if (isFlat64() && !mirIsI64(this.mod, this.fn.valTy[valId])) {
        this.b.writeByte(0xad if !mirIsSignedInt(this.mod, this.fn.valTy[valId]) else 0xac);
      }
    }
  }
  private drop(): void { this.b.writeByte(0x1a); }

  private emitZero(ty: i32): void {
    let gcIdx = this.gcTypeIdxForType(ty);
    if (gcIdx >= 0) {
      this.b.writeByte(0xd0); // ref.null $t
      emitI32(this.b, gcIdx);
      return;
    }
    let wt = mirWasmValType(this.mod, ty);
    if (wt == WT_I64) this.i64Const(0 as i64);
    else if (wt == WT_F32) { this.b.writeByte(0x43); this.b.writeF32(0.0); }
    else if (wt == WT_F64) { this.b.writeByte(0x44); this.b.writeF64(0.0); }
    else if (wt == WT_V128) {
      this.b.writeByte(0xfd); emitU32(this.b, 0x0c);
      for (let i = 0; i < 16; i += 1) this.b.writeByte(0);
    } else this.i32Const(0);
  }

  private emitLoadVal(v: i32): void {
    if (v < 0 || v >= this.fn.valCount) {
      this.i32Const(0);
      return;
    }
    unsafe { if ((this.valStacked as usize) != 0 && this.valStacked[v] != 0u8) {
      return;
    }
    let li = this.valLocal[v];
    if (li >= 0) {
      this.localGet(li);
    } else {
      this.emitZero(this.fn.valTy[v]);
    } }
  }

  private emitStoreVal(v: i32): void {
    if (v < 0 || v >= this.fn.valCount) {
      this.drop();
      return;
    }
    unsafe { if ((this.valStacked as usize) != 0 && this.valStacked[v] != 0u8) {
      return;
    }
    let li = this.valLocal[v];
    if (li >= 0) {
      this.localSet(li);
    } else {
      this.drop();
    } }
  }

  // Verified producers that ALWAYS leave exactly 1 value on the WASM stack and call emitStoreVal(dst) last.
  private isStackableProducer(op: i32, iTy: i32): bool {
    switch (op) {
      case MIR_OP_CONST_INT:
      case MIR_OP_CONST_BOOL:
      case MIR_OP_CONST_FLOAT:
      case MIR_OP_CONST_NULL:
      case MIR_OP_STR_ADDR:
      case MIR_OP_FN_ADDR:
      case MIR_OP_SELECT:
      case MIR_OP_SELECT_CT:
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
      case MIR_OP_LSHR:
      case MIR_OP_NEG:
      case MIR_OP_BITNOT:
      case MIR_OP_LNOT:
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
      case MIR_OP_STACK_LOAD:
      case MIR_OP_LOAD:
      case MIR_OP_FIELD_ADDR:
      case MIR_OP_INDEX_ADDR:
      case MIR_OP_GLOBAL_LOAD:
      case MIR_OP_MEM_GROW:
      case MIR_OP_CALL:
      case MIR_OP_CALL_INDIRECT:
      case MIR_OP_ATOMIC_LOAD:
      case MIR_OP_ATOMIC_CAS:
      case MIR_OP_ATOMIC_RMW:
        return true;
      case MIR_OP_COPY:
        return !mirIsVec256(this.mod, iTy);
      default:
        return false;
    }
  }

  // Verified consumers that ALWAYS emit emitLoadVal(arg0) as their very first WASM op, exactly once.
  // NOTE: MIR_OP_NEG is excluded because emitInst pushes constant 0 before arg0.
  private isStackableConsumerArg0(nx: i32, dst: i32): bool {
    let fn = this.fn;
    unsafe { let ac = fn.instArgCount[nx] as i32;
    if (ac < 1) return false;
    let ast = fn.instArgStart[nx];
    if (fn.argPool[ast] != dst) return false;
    let op = fn.instOp[nx] as i32;
    switch (op) {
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
      case MIR_OP_LSHR:
      case MIR_OP_ASHR:
      case MIR_OP_FADD:
      case MIR_OP_FSUB:
      case MIR_OP_FMUL:
      case MIR_OP_FDIV:
      case MIR_OP_FCMP:
      case MIR_OP_INDEX_ADDR:
        return ac >= 2;
      case MIR_OP_ICMP: {
        if (ac < 2) return false;
        let rv = fn.argPool[ast + 1];
        if (rv < 0 || rv >= fn.valCount) return false;
        return !this.isGcRefType(fn.valTy[dst]) && !this.isGcRefType(fn.valTy[rv]);
      }
      case MIR_OP_BITNOT:
      case MIR_OP_LNOT:
      case MIR_OP_FNEG:
      case MIR_OP_CAST:
      case MIR_OP_LOAD:
      case MIR_OP_FIELD_ADDR:
        return true;
      case MIR_OP_COPY:
        return !mirIsVec256(this.mod, fn.instTy[nx]);
      default:
        return false;
    } }
  }

  private assignPooledLocals(
    vc: i32,
    isPoolCand: u8*,
    valWt: i32*,
    startPos: i32*,
    endPos: i32*
  ): void {
    unsafe { let order = scratchAlloc(((vc + 1) as usize) * 4) as i32*;
    let orderCnt = 0;
    for (let v = 0; v < vc; v += 1) {
      if (isPoolCand[v] != 0u8) {
        if (endPos[v] < 0) {
          startPos[v] = 0;
          endPos[v] = 1;
        }
        order[orderCnt] = v;
        orderCnt += 1;
      }
    }
    // Sort by startPos (simple O(n log n) shell sort — fast and Stage-0 safe).
    let gap = orderCnt >> 1;
    while (gap > 0) {
      for (let i = gap; i < orderCnt; i += 1) {
        let key = order[i];
        let ks = startPos[key];
        let j = i;
        while (j >= gap && startPos[order[j - gap]] > ks) {
          order[j] = order[j - gap];
          j -= gap;
        }
        order[j] = key;
      }
      gap = gap >> 1;
    }

    let active = scratchAlloc(((orderCnt + 1) as usize) * 4) as i32*;
    let activeCnt = 0;
    let freeCap = orderCnt + 1;
    let freeStk = scratchAlloc(((5 * freeCap) as usize) * 4) as i32*;
    let freeTop = scratchAlloc(5 * 4) as i32*;
    for (let bk = 0; bk < 5; bk += 1) freeTop[bk] = 0;

    for (let oi = 0; oi < orderCnt; oi += 1) {
      let v = order[oi];
      let vs = startPos[v];
      let na = 0;
      for (let ai = 0; ai < activeCnt; ai += 1) {
        let av = active[ai];
        if (endPos[av] <= vs) {
          let abk = this.wtBucket(valWt[av]);
          let t = freeTop[abk];
          freeStk[abk * freeCap + t] = this.valLocal[av];
          freeTop[abk] = t + 1;
        } else {
          active[na] = av;
          na += 1;
        }
      }
      activeCnt = na;
      let bk = this.wtBucket(valWt[v]);
      let t = freeTop[bk];
      if (t > 0) {
        t -= 1;
        freeTop[bk] = t;
        this.valLocal[v] = freeStk[bk * freeCap + t];
      } else {
        this.valLocal[v] = this.allocLoc(valWt[v]);
      }
      active[activeCnt] = v;
      activeCnt += 1;
    } }
  }

  private emitLoadOp(ty: i32): void {
    let b = this.b;
    let mod = this.mod;
    if (mirIsVec(mod, ty)) {
      b.writeByte(0xfd); emitU32(b, 0x00); emitU32(b, 0); emitU32(b, 0);
      return;
    }
    if (mirIsF64(mod, ty)) { b.writeByte(0x2b); emitU32(b, 0); emitU32(b, 0); return; }
    if (mirIsF32(mod, ty)) { b.writeByte(0x2a); emitU32(b, 0); emitU32(b, 0); return; }
    if (mirIsI64(mod, ty)) { b.writeByte(0x29); emitU32(b, 0); emitU32(b, 0); return; }
    unsafe { let k = mod.tyKind[ty] if (ty >= 0 && ty < mod.tyCount) else MIR_TY_INT;
    if (k == MIR_TY_BOOL) { b.writeByte(0x2d); emitU32(b, 0); emitU32(b, 0); return; }
    if (k == MIR_TY_INT) {
      let bits = mod.tyBits[ty];
      let sgn = mod.tyLenOrRank[ty] != 0;
      if (bits == 8) { b.writeByte(0x2c if sgn else 0x2d); emitU32(b, 0); emitU32(b, 0); return; }
      if (bits == 16) { b.writeByte(0x2e if sgn else 0x2f); emitU32(b, 0); emitU32(b, 0); return; }
    } }
    b.writeByte(0x28); emitU32(b, 0); emitU32(b, 0);
  }

  private emitMirAtomicOp(op32: i32, elemTy: i32, signExtendResult: bool): void {
    let b = this.b;
    let mod = this.mod;
    b.writeByte(0xfe);
    unsafe { if (mirIsI64(mod, elemTy)) {
      b.writeByte(op32 + 1); emitU32(b, 3); emitU32(b, 0);
    } else if (elemTy >= 0 && elemTy < mod.tyCount && mod.tyKind[elemTy] == MIR_TY_INT && mod.tyBits[elemTy] == 8) {
      b.writeByte(op32 + 2); emitU32(b, 0); emitU32(b, 0);
      if (signExtendResult && mod.tyLenOrRank[elemTy] != 0) b.writeByte(0xc0);
    } else if (elemTy >= 0 && elemTy < mod.tyCount && mod.tyKind[elemTy] == MIR_TY_INT && mod.tyBits[elemTy] == 16) {
      b.writeByte(op32 + 3); emitU32(b, 1); emitU32(b, 0);
      if (signExtendResult && mod.tyLenOrRank[elemTy] != 0) b.writeByte(0xc1);
    } else {
      b.writeByte(op32); emitU32(b, 2); emitU32(b, 0);
    } }
  }

  private emitStoreOp(ty: i32): void {
    let b = this.b;
    let mod = this.mod;
    if (mirIsVec(mod, ty)) {
      b.writeByte(0xfd); emitU32(b, 0x0b); emitU32(b, 0); emitU32(b, 0);
      return;
    }
    if (mirIsF64(mod, ty)) { b.writeByte(0x39); emitU32(b, 0); emitU32(b, 0); return; }
    if (mirIsF32(mod, ty)) { b.writeByte(0x38); emitU32(b, 0); emitU32(b, 0); return; }
    if (mirIsI64(mod, ty)) { b.writeByte(0x37); emitU32(b, 0); emitU32(b, 0); return; }
    unsafe { let k = mod.tyKind[ty] if (ty >= 0 && ty < mod.tyCount) else MIR_TY_INT;
    if (k == MIR_TY_BOOL) { b.writeByte(0x3a); emitU32(b, 0); emitU32(b, 0); return; }
    if (k == MIR_TY_INT) {
      let bits = mod.tyBits[ty];
      if (bits == 8) { b.writeByte(0x3a); emitU32(b, 0); emitU32(b, 0); return; }
      if (bits == 16) { b.writeByte(0x3b); emitU32(b, 0); emitU32(b, 0); return; }
    } }
    b.writeByte(0x36); emitU32(b, 0); emitU32(b, 0);
  }

  private emitNarrowNormalize(ty: i32): void {
    let ns = mirIsNarrowSigned(this.mod, ty);
    if (ns == 0) return;
    if (ns == 1) { this.b.writeByte(0xc0); } // i32.extend8_s
    else if (ns == -1) { this.i32Const(0xff); this.b.writeByte(0x71); } // i32.and 0xff
    else if (ns == 2) { this.b.writeByte(0xc1); } // i32.extend16_s
    else if (ns == -2) { this.i32Const(0xffff); this.b.writeByte(0x71); } // i32.and 0xffff
  }

  private emitBumpAllocZero(size: i32, dstLocal: i32): void {
    let aligned = (size + 7) & ~7;
    if (aligned < 8) aligned = 8;
    let b = this.b;
    if (this.allocFnIdx >= 0) {
      this.ptrConst(aligned);
      b.writeByte(0x10); emitU32(b, this.allocFnIdx); // call alloc(aligned)
      this.localTee(dstLocal);
      this.i32Const(0);
      this.ptrConst(aligned);
      b.writeByte(0xfc); emitU32(b, 11); b.writeByte(0x00); // memory.fill
      return;
    }
    let growPages = (aligned + 65535) >> 16;
    if (growPages < 16) growPages = 16;
    if (this.sharedMem && this.bumpMemAddr >= 0) {
      // Lazy atomic init of bump counter from 0 -> bumpStart.
      this.ptrConst(this.bumpMemAddr);
      this.ptrConst(0);
      this.ptrConst(this.bumpStart);
      if (isFlat64()) {
        b.writeByte(0xfe); b.writeByte(0x49); emitU32(b, 3); emitU32(b, 0); // i64.atomic.rmw.cmpxchg
        this.drop();
        this.ptrConst(this.bumpMemAddr);
        this.ptrConst(aligned);
        b.writeByte(0xfe); b.writeByte(0x1f); emitU32(b, 3); emitU32(b, 0); // i64.atomic.rmw.add
      } else {
        b.writeByte(0xfe); b.writeByte(0x48); emitU32(b, 2); emitU32(b, 0); // i32.atomic.rmw.cmpxchg
        this.drop();
        this.ptrConst(this.bumpMemAddr);
        this.ptrConst(aligned);
        b.writeByte(0xfe); b.writeByte(0x1e); emitU32(b, 2); emitU32(b, 0); // i32.atomic.rmw.add
      }
      this.localSet(dstLocal);
      // Grow linear memory if dstLocal + aligned > memory.size * 65536
      this.localGet(dstLocal);
      this.ptrConst(aligned);
      this.ptrAdd();
      b.writeByte(0x3f); b.writeByte(0x00); // memory.size
      this.ptrConst(16);
      this.ptrShl();
      this.ptrGtU();
      b.writeByte(0x04); b.writeByte(0x40);
      this.ptrConst(growPages);
      b.writeByte(0x40); b.writeByte(0x00); // memory.grow
      this.drop();
      b.writeByte(0x0b);
    } else {
      // Grow linear memory if bump + aligned > memory.size * 65536
      this.globalGet(this.bumpGlobalIdx);
      this.ptrConst(aligned);
      this.ptrAdd();
      b.writeByte(0x3f); b.writeByte(0x00); // memory.size
      this.ptrConst(16);
      this.ptrShl();
      this.ptrGtU();
      b.writeByte(0x04); b.writeByte(0x40);
      this.ptrConst(growPages);
      b.writeByte(0x40); b.writeByte(0x00); // memory.grow
      this.drop();
      b.writeByte(0x0b);

      this.globalGet(this.bumpGlobalIdx);
      this.localTee(dstLocal);
      this.ptrConst(aligned);
      this.ptrAdd();
      this.globalSet(this.bumpGlobalIdx);
    }

    this.localGet(dstLocal);
    this.i32Const(0);
    this.ptrConst(aligned);
    b.writeByte(0xfc); emitU32(b, 11); b.writeByte(0x00); // memory.fill
  }

  private emitStackLimit(): void {
    if (this.sharedMem && this.spLimitGlobalIdx >= 0) {
      this.globalGet(this.spLimitGlobalIdx);
    } else {
      this.ptrConst(this.stackLimit);
    }
  }

  private emitStackAllocZero(size: i32, dstLocal: i32): void {
    let aligned = (size + 7) & ~7;
    if (aligned < 8) aligned = 8;
    let b = this.b;
    this.globalGet(this.spGlobalIdx);
    this.ptrConst(aligned);
    this.ptrAdd();
    this.emitStackLimit();
    this.ptrLeU();
    b.writeByte(0x04); b.writeByte(0x40);
    this.globalGet(this.spGlobalIdx);
    this.localTee(dstLocal);
    this.ptrConst(aligned);
    this.ptrAdd();
    this.globalSet(this.spGlobalIdx);
    this.localGet(dstLocal);
    this.i32Const(0);
    this.ptrConst(aligned);
    b.writeByte(0xfc); emitU32(b, 11); b.writeByte(0x00);
    b.writeByte(0x05);
    this.emitBumpAllocZero(aligned, dstLocal);
    b.writeByte(0x0b);
  }

  private emitRetSlotAlloc(size: i32, dstLocal: i32): void {
    // Allocate return value-struct directly at caller's savedSp so callee stack frames
    // reclaim cleanly without leaking bump heap memory.
    let aligned = (size + 7) & ~7;
    if (aligned < 8) aligned = 8;
    let b = this.b;
    this.localGet(this.savedSpLocal);
    this.ptrConst(aligned);
    this.ptrAdd();
    this.emitStackLimit();
    this.ptrLeU();
    b.writeByte(0x04); b.writeByte(0x40);
    this.localGet(this.savedSpLocal);
    this.localTee(dstLocal);
    this.ptrConst(aligned);
    this.ptrAdd();
    this.localSet(this.savedSpLocal); // advance savedSp past returned struct so TERM_RET preserves it!
    b.writeByte(0x05);
    this.emitBumpAllocZero(aligned, dstLocal);
    b.writeByte(0x0b);
  }

  emitFunctionBody(): ByteBuffer {
    let fn = this.fn;
    let mod = this.mod;
    let vc = fn.valCount;

    // 1. Identify promotable scalar STACK_SLOTs (imm64 == 0, extra == 0, only non-volatile STACK_LOAD/STORE).
    unsafe { let slotState = scratchAlloc(((vc + 1) as usize) * 4) as i32*; // 0=none, 1=cand, -1=bad
    for (let i = 0; i <= vc; i += 1) slotState[i] = 0;
    let anySlot = false;
    let maxEdgeArgs = 0;
    let needBucket = scratchAlloc(5 * 4) as i32*;
    for (let k = 0; k < 5; k += 1) needBucket[k] = 0;
    let needV128 = false;
    let needScrI64_3 = false;

    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      let ac0 = fn.blkArg0Count[bi];
      let ac1 = fn.blkArg1Count[bi];
      if (ac0 > maxEdgeArgs) maxEdgeArgs = ac0;
      if (ac1 > maxEdgeArgs) maxEdgeArgs = ac1;
      let bps = fn.blkParamStart[bi];
      let bpc = fn.blkParamCount[bi];
      if (bpc > 1) {
        for (let pi = 0; pi < bpc; pi += 1) {
          let pv = fn.argPool[bps + pi];
          let wtC = this.valTypeCode(fn.valTy[pv]);
          if (wtC >= 0) {
            let bk = this.wtBucket(wtC);
            needBucket[bk] = 1;
          }
        }
      }
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        if (op == MIR_OP_STACK_SLOT && fn.instImm64[ii] == (0 as i64) && fn.instExtra[ii] == 0) {
          let dst = fn.instDstVal[ii];
          if (dst >= 0 && dst < vc) {
            slotState[dst] = 1;
            anySlot = true;
          }
        }
        if (mirIsVec(mod, fn.instTy[ii]) || op == MIR_OP_VEC_OP) needV128 = true;
        if (
          (op == MIR_OP_ADD || op == MIR_OP_SUB || op == MIR_OP_MUL) &&
          instOvfMode(fn.instFlags[ii] as i32) == OVF_TRAP &&
          mirIsI64(mod, fn.instTy[ii]) &&
          mirIsSignedInt(mod, fn.instTy[ii])
        ) {
          needScrI64_3 = true;
        }
        if (op == MIR_OP_FREM) {
          let ty = fn.instTy[ii];
          if (mirIsF32(mod, ty)) needBucket[2] = 1;
          else needBucket[3] = 1;
        }
        if (op == MIR_OP_ATOMIC_RMW && (fn.instExtra[ii] == BUILTIN_ATOMIC_MIN || fn.instExtra[ii] == BUILTIN_ATOMIC_MAX)) {
          needV128 = needV128; // uses scrI32 / scrI64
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
            if (av >= 0 && av < vc && slotState[av] == 1) {
              let ok = false;
              if (!instIsVolatile(fn.instFlags[ii] as i32)) {
                if (op == MIR_OP_STACK_LOAD && k == 0) ok = true;
                else if (op == MIR_OP_STACK_STORE && k == 0) ok = true;
              }
              if (!ok) slotState[av] = -1;
            }
          }
          ii = fn.instNext[ii];
        }
        let top = fn.blkTermOp[bi];
        if (top == TERM_BR) {
          let cv = fn.blkCondVal[bi];
          if (cv >= 0 && cv < vc && slotState[cv] == 1) slotState[cv] = -1;
        } else if (top == TERM_RET) {
          let rv = fn.blkRetVal[bi];
          if (rv >= 0 && rv < vc && slotState[rv] == 1) slotState[rv] = -1;
        } else if (top == TERM_SWITCH) {
          let cv = fn.blkCondVal[bi];
          if (cv >= 0 && cv < vc && slotState[cv] == 1) slotState[cv] = -1;
        }
        let a0s = fn.blkArg0Start[bi];
        let a0c = fn.blkArg0Count[bi];
        for (let k = 0; k < a0c; k += 1) {
          let av = fn.argPool[a0s + k];
          if (av >= 0 && av < vc && slotState[av] == 1) slotState[av] = -1;
        }
        let a1s = fn.blkArg1Start[bi];
        let a1c = fn.blkArg1Count[bi];
        for (let k = 0; k < a1c; k += 1) {
          let av = fn.argPool[a1s + k];
          if (av >= 0 && av < vc && slotState[av] == 1) slotState[av] = -1;
        }
      }
    }

    // Check if any non-promoted STACK_SLOT uses shadow stack (imm64 == 0, 1, or 3).
    // Closure-box wrappers (_lmb_ / _fnw_) escape callee return-slot pointers through
    // the caller-supplied args buffer, so they only save/restore __sp if they have their own imm==3 slot.
    let isClosureBox = bytesStartsWith(fn.namePtr, fn.nameLen, "_lmb_" as usize, 5) ||
      bytesStartsWith(fn.namePtr, fn.nameLen, "_fnw_" as usize, 5);
    let hasOwnRetSlot = false;
    let usesCalleeOrLocalStack = false;
    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        if (op == MIR_OP_STACK_SLOT) {
          let dst = fn.instDstVal[ii];
          let isPromoted = dst >= 0 && dst < vc && slotState[dst] == 1;
          if (fn.instImm64[ii] == (3 as i64)) {
            hasOwnRetSlot = true;
          } else if (!isPromoted && fn.instImm64[ii] != (2 as i64) && fn.instImm64[ii] != (4 as i64)) {
            usesCalleeOrLocalStack = true;
          }
        } else if (
          op == MIR_OP_BUILTIN &&
          (fn.instExtra[ii] == BUILTIN_STACK_ALLOC ||
            fn.instExtra[ii] == BUILTIN_MIR_SP_SAVE ||
            fn.instExtra[ii] == BUILTIN_MIR_SP_RESTORE)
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
    this.usesShadowStack = hasOwnRetSlot || (!isClosureBox && usesCalleeOrLocalStack);

    // 2. Allocate WASM locals (params 0..paramCount-1 are implicit).
    let needV256 = false;
    for (let vi = 0; vi < vc; vi += 1) {
      if (mirIsVec256(mod, fn.valTy[vi])) { needV256 = true; needV128 = true; break; }
    }
    let locWtCap = vc * (2 if needV256 else 1) + 40 + maxEdgeArgs * 7;
    this.locWtCap = locWtCap;
    this.locWts = scratchAlloc((locWtCap as usize) * 4) as i32*;
    this.extraLocCount = 0;
    let isSingleStraight = fn.blkCount == 1 && (fn.blkTermOp[0] == TERM_RET || fn.blkTermOp[0] == TERM_UNREACHABLE);
    let useStructured = (!isSingleStraight && fn.blkCount > 1) && this.prepareStructuredCfg();

    // Map entry params directly (never pooled).
    for (let pi = 0; pi < fn.paramCount; pi += 1) {
      let pv = fn.paramValStart + pi;
      this.valLocal[pv] = pi;
    }

    // Value-stack forwarding (stackification) for single-use same-block temporaries.
    let valStacked = scratchAlloc((vc + 1) as usize) as u8*;
    for (let i = 0; i <= vc; i += 1) valStacked[i] = 0u8;
    if (vc > 0 && fn.blkCount > 0) {
      let scStk = scratchMark();
      let useCnt = scratchAlloc(((vc + 1) as usize) * 4) as i32*;
      for (let i = 0; i <= vc; i += 1) useCnt[i] = 0;
      for (let bi = 0; bi < fn.blkCount; bi += 1) {
        let ii = fn.blkFirstInst[bi];
        while (ii >= 0) {
          let ac = fn.instArgCount[ii] as i32;
          let ast = fn.instArgStart[ii];
          for (let k = 0; k < ac; k += 1) {
            let av = fn.argPool[ast + k];
            if (av >= 0 && av < vc) useCnt[av] += 1;
          }
          ii = fn.instNext[ii];
        }
        let top = fn.blkTermOp[bi];
        if (top == TERM_BR || top == TERM_SWITCH) {
          let cv = fn.blkCondVal[bi];
          if (cv >= 0 && cv < vc) useCnt[cv] += 1;
        } else if (top == TERM_RET) {
          let rv = fn.blkRetVal[bi];
          if (rv >= 0 && rv < vc) useCnt[rv] += 1;
        }
        let a0s = fn.blkArg0Start[bi];
        for (let k = 0; k < fn.blkArg0Count[bi]; k += 1) {
          let av = fn.argPool[a0s + k];
          if (av >= 0 && av < vc) useCnt[av] += 1;
        }
        let a1s = fn.blkArg1Start[bi];
        for (let k = 0; k < fn.blkArg1Count[bi]; k += 1) {
          let av = fn.argPool[a1s + k];
          if (av >= 0 && av < vc) useCnt[av] += 1;
        }
      }
      let fnRetNonVoid =
        fn.retTy >= 0 &&
        fn.retTy < mod.tyCount &&
        fn.retTy != TY_MIR_VOID &&
        mod.tyKind[fn.retTy] != MIR_TY_VOID;
      let fnRetWt = this.valTypeCode(fn.retTy) if fnRetNonVoid else -1;
      for (let bi = 0; bi < fn.blkCount; bi += 1) {
        let top = fn.blkTermOp[bi];
        let tailIi = this.findTailCallInst(bi);
        let ii = fn.blkFirstInst[bi];
        while (ii >= 0) {
          let nx = fn.instNext[ii];
          let dst = fn.instDstVal[ii];
          if (
            ii != tailIi &&
            dst >= 0 &&
            dst < vc &&
            useCnt[dst] == 1 &&
            fn.valIsParam[dst] == 0u8 &&
            slotState[dst] != 1 &&
            this.valLocal[dst] < 0
          ) {
            let dTy = fn.valTy[dst];
            let iTy = fn.instTy[ii];
            let dOk =
              dTy >= 0 &&
              dTy < mod.tyCount &&
              dTy != TY_MIR_VOID &&
              mod.tyKind[dTy] != MIR_TY_VOID &&
              iTy >= 0 &&
              iTy < mod.tyCount &&
              iTy != TY_MIR_VOID &&
              mod.tyKind[iTy] != MIR_TY_VOID &&
              !mirIsVec256(mod, dTy) &&
              !mirIsVec256(mod, iTy) &&
              this.valTypeCode(dTy) >= 0;
            if (dOk && this.isStackableProducer(fn.instOp[ii] as i32, iTy)) {
              if (nx >= 0) {
                if (this.isStackableConsumerArg0(nx, dst)) {
                  valStacked[dst] = 1u8;
                }
              } else if (
                (top == TERM_RET &&
                  !this.usesShadowStack &&
                  fnRetNonVoid &&
                  fn.blkRetVal[bi] == dst &&
                  this.valTypeCode(dTy) == fnRetWt) ||
                (top == TERM_BR && fn.blkCondVal[bi] == dst)
              ) {
                valStacked[dst] = 1u8;
              }
            }
          }
          ii = nx;
        }
      }
      scratchReset(scStk);
    }
    this.valStacked = valStacked;

    // Exact backward-dataflow bitset coalescing (falls back to safe 1-per-value on >4M-word CFGs).
    let bc = fn.blkCount;
    let words = (vc + 31) >> 5;
    let coalesced = false;
    if (bc > 0 && vc > 0 && words > 0 && bc <= 16384 && vc <= 65536 && bc * words <= 4194304) {
      let scCoal = scratchMark();
      let totalWords = (bc * words) as usize;
      let blkDef = scratchAlloc(totalWords * 4) as i32*;
      let blkUse = scratchAlloc(totalWords * 4) as i32*;
      let blkIn = scratchAlloc(totalWords * 4) as i32*;
      let blkOut = scratchAlloc(totalWords * 4) as i32*;
      for (let i: usize = 0; i < totalWords; i += 1) {
        blkDef[i] = 0; blkUse[i] = 0; blkIn[i] = 0; blkOut[i] = 0;
      }
      let blkStart = scratchAlloc(((bc + 1) as usize) * 4) as i32*;
      let blkEnd = scratchAlloc(((bc + 1) as usize) * 4) as i32*;
      let startPos = scratchAlloc(((vc + 1) as usize) * 4) as i32*;
      let endPos = scratchAlloc(((vc + 1) as usize) * 4) as i32*;
      let valWt = scratchAlloc(((vc + 1) as usize) * 4) as i32*;
      let isPoolCand = scratchAlloc((vc + 1) as usize) as u8*;
      for (let v = 0; v <= vc; v += 1) {
        startPos[v] = 2147483647;
        endPos[v] = -1;
        valWt[v] = 0;
        isPoolCand[v] = 0u8;
      }

      // First allocate dedicated locals for promoted STACK_SLOTs and 256-bit high halves,
      // and mark ordinary SSA values as poolable candidates.
      for (let bi = 0; bi < bc; bi += 1) {
        let bps = fn.blkParamStart[bi];
        let bpc = fn.blkParamCount[bi];
        for (let pi = 0; pi < bpc; pi += 1) {
          let pv = fn.argPool[bps + pi];
          if (pv >= 0 && pv < vc && this.valLocal[pv] < 0 && valStacked[pv] == 0u8) {
            let wt = this.valTypeCode(fn.valTy[pv]);
            if (wt < 0) {
              this.valLocal[pv] = this.allocLoc(wt);
            } else {
              valWt[pv] = wt;
              isPoolCand[pv] = 1u8;
              if (mirIsVec256(mod, fn.valTy[pv])) {
                this.valLocalHi[pv] = this.allocLoc(WT_V128);
              }
            }
          }
        }
        let ii = fn.blkFirstInst[bi];
        while (ii >= 0) {
          let dst = fn.instDstVal[ii];
          if (dst >= 0 && dst < vc) {
            if (slotState[dst] == 1) {
              let pTy = fn.valTy[dst];
              let eTy = mod.tyElem[pTy] if (pTy >= 0 && pTy < mod.tyCount && mod.tyKind[pTy] == MIR_TY_PTR) else TY_MIR_I32;
              this.slotPromoted[dst] = this.allocLoc(this.valTypeCode(eTy));
            } else if (fn.valTy[dst] != TY_MIR_VOID && this.valLocal[dst] < 0 && valStacked[dst] == 0u8) {
              let wt = this.valTypeCode(fn.valTy[dst]);
              if (wt < 0) {
                this.valLocal[dst] = this.allocLoc(wt);
              } else {
                valWt[dst] = wt;
                isPoolCand[dst] = 1u8;
                if (mirIsVec256(mod, fn.valTy[dst])) {
                  this.valLocalHi[dst] = this.allocLoc(WT_V128);
                }
              }
            }
          }
          ii = fn.instNext[ii];
        }
      }

      // Linear numbering & local def/use sets.
      let curPos = 0;
      for (let bi = 0; bi < bc; bi += 1) {
        let row = bi * words;
        blkStart[bi] = curPos;
        let bps = fn.blkParamStart[bi];
        let bpc = fn.blkParamCount[bi];
        for (let pi = 0; pi < bpc; pi += 1) {
          let pv = fn.argPool[bps + pi];
          if (pv >= 0 && pv < vc && isPoolCand[pv] != 0u8) {
            let pw = row + (pv >> 5);
            blkDef[pw] = blkDef[pw] | (1 << (pv & 31));
            if (curPos < startPos[pv]) startPos[pv] = curPos;
            if (curPos + 1 > endPos[pv]) endPos[pv] = curPos + 1;
          }
        }
        let ii = fn.blkFirstInst[bi];
        while (ii >= 0) {
          curPos += 2;
          let ac = fn.instArgCount[ii] as i32;
          let ast = fn.instArgStart[ii];
          for (let k = 0; k < ac; k += 1) {
            let av = fn.argPool[ast + k];
            if (av >= 0 && av < vc && isPoolCand[av] != 0u8) {
              let aw = av >> 5;
              let am = 1 << (av & 31);
              if ((blkDef[row + aw] & am) == 0) blkUse[row + aw] = blkUse[row + aw] | am;
              if (curPos < startPos[av]) startPos[av] = curPos;
              if (curPos > endPos[av]) endPos[av] = curPos;
            }
          }
          let dst = fn.instDstVal[ii];
          if (dst >= 0 && dst < vc && isPoolCand[dst] != 0u8) {
            let dw = dst >> 5;
            let dm = 1 << (dst & 31);
            blkDef[row + dw] = blkDef[row + dw] | dm;
            if (curPos < startPos[dst]) startPos[dst] = curPos;
            if (curPos + 1 > endPos[dst]) endPos[dst] = curPos + 1;
          }
          ii = fn.instNext[ii];
        }
        curPos += 2;
        blkEnd[bi] = curPos;
        let top = fn.blkTermOp[bi];
        if (top == TERM_BR || top == TERM_SWITCH) {
          let cv = fn.blkCondVal[bi];
          if (cv >= 0 && cv < vc && isPoolCand[cv] != 0u8) {
            let cw = cv >> 5;
            let cm = 1 << (cv & 31);
            if ((blkDef[row + cw] & cm) == 0) blkUse[row + cw] = blkUse[row + cw] | cm;
            if (curPos < startPos[cv]) startPos[cv] = curPos;
            if (curPos > endPos[cv]) endPos[cv] = curPos;
          }
        } else if (top == TERM_RET) {
          let rv = fn.blkRetVal[bi];
          if (rv >= 0 && rv < vc && isPoolCand[rv] != 0u8) {
            let rw = rv >> 5;
            let rm = 1 << (rv & 31);
            if ((blkDef[row + rw] & rm) == 0) blkUse[row + rw] = blkUse[row + rw] | rm;
            if (curPos < startPos[rv]) startPos[rv] = curPos;
            if (curPos > endPos[rv]) endPos[rv] = curPos;
          }
        }
        let a0s = fn.blkArg0Start[bi];
        for (let k = 0; k < fn.blkArg0Count[bi]; k += 1) {
          let av = fn.argPool[a0s + k];
          if (av >= 0 && av < vc && isPoolCand[av] != 0u8) {
            let aw = av >> 5;
            let am = 1 << (av & 31);
            if ((blkDef[row + aw] & am) == 0) blkUse[row + aw] = blkUse[row + aw] | am;
            if (curPos < startPos[av]) startPos[av] = curPos;
            if (curPos > endPos[av]) endPos[av] = curPos;
          }
        }
        let a1s = fn.blkArg1Start[bi];
        for (let k = 0; k < fn.blkArg1Count[bi]; k += 1) {
          let av = fn.argPool[a1s + k];
          if (av >= 0 && av < vc && isPoolCand[av] != 0u8) {
            let aw = av >> 5;
            let am = 1 << (av & 31);
            if ((blkDef[row + aw] & am) == 0) blkUse[row + aw] = blkUse[row + aw] | am;
            if (curPos < startPos[av]) startPos[av] = curPos;
            if (curPos > endPos[av]) endPos[av] = curPos;
          }
        }
      }

      // Backward dataflow liveness fixpoint.
      let lvChanged = true;
      let lvGuard = 0;
      while (lvChanged && lvGuard < 256) {
        lvChanged = false;
        lvGuard += 1;
        let bi = bc - 1;
        while (bi >= 0) {
          let row = bi * words;
          let top = fn.blkTermOp[bi];
          if (top == TERM_JMP || top == TERM_BR) {
            let s0 = fn.blkSucc0[bi];
            if (s0 >= 0 && s0 < bc) {
              let sr = s0 * words;
              for (let w = 0; w < words; w += 1) {
                let nw = blkOut[row + w] | blkIn[sr + w];
                if (nw != blkOut[row + w]) { blkOut[row + w] = nw; lvChanged = true; }
              }
            }
            if (top == TERM_BR) {
              let s1 = fn.blkSucc1[bi];
              if (s1 >= 0 && s1 < bc) {
                let sr = s1 * words;
                for (let w = 0; w < words; w += 1) {
                  let nw = blkOut[row + w] | blkIn[sr + w];
                  if (nw != blkOut[row + w]) { blkOut[row + w] = nw; lvChanged = true; }
                }
              }
            }
          } else if (top == TERM_SWITCH) {
            let s0 = fn.blkSucc0[bi];
            if (s0 >= 0 && s0 < bc) {
              let sr = s0 * words;
              for (let w = 0; w < words; w += 1) {
                let nw = blkOut[row + w] | blkIn[sr + w];
                if (nw != blkOut[row + w]) { blkOut[row + w] = nw; lvChanged = true; }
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
                  if (nw != blkOut[row + w]) { blkOut[row + w] = nw; lvChanged = true; }
                }
              }
            }
          }
          for (let w = 0; w < words; w += 1) {
            let nw = blkUse[row + w] | (blkOut[row + w] & (blkDef[row + w] ^ -1));
            if (nw != blkIn[row + w]) { blkIn[row + w] = nw; lvChanged = true; }
          }
          bi -= 1;
        }
      }

      // Extend intervals across every block where v is live-in or live-out.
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
            if ((inW & bit) != 0) {
              if (bs < startPos[v]) startPos[v] = bs;
              if (bs + 1 > endPos[v]) endPos[v] = bs + 1;
            }
            if ((outW & bit) != 0) {
              if (be - 1 < startPos[v]) startPos[v] = be - 1;
              if (be > endPos[v]) endPos[v] = be;
            }
          }
        }
      }

      // Linear-scan local reuse per WASM value-type bucket (0..4).
      this.assignPooledLocals(vc, isPoolCand, valWt, startPos, endPos);
      scratchReset(scCoal);
      coalesced = true;
    }

    if (!coalesced) {
      // Safe fallback for extreme >4M-word CFGs: 1 WASM local per non-stacked SSA value.
      for (let bi = 0; bi < bc; bi += 1) {
        let bps = fn.blkParamStart[bi];
        let bpc = fn.blkParamCount[bi];
        for (let pi = 0; pi < bpc; pi += 1) {
          let pv = fn.argPool[bps + pi];
          if (pv >= 0 && pv < vc && this.valLocal[pv] < 0 && valStacked[pv] == 0u8) {
            this.valLocal[pv] = this.allocLoc(this.valTypeCode(fn.valTy[pv]));
            if (mirIsVec256(mod, fn.valTy[pv])) {
              this.valLocalHi[pv] = this.allocLoc(WT_V128);
            }
          }
        }
        let ii = fn.blkFirstInst[bi];
        while (ii >= 0) {
          let dst = fn.instDstVal[ii];
          if (dst >= 0 && dst < vc) {
            if (slotState[dst] == 1) {
              let pTy = fn.valTy[dst];
              let eTy = mod.tyElem[pTy] if (pTy >= 0 && pTy < mod.tyCount && mod.tyKind[pTy] == MIR_TY_PTR) else TY_MIR_I32;
              this.slotPromoted[dst] = this.allocLoc(this.valTypeCode(eTy));
            } else if (fn.valTy[dst] != TY_MIR_VOID && this.valLocal[dst] < 0 && valStacked[dst] == 0u8) {
              this.valLocal[dst] = this.allocLoc(this.valTypeCode(fn.valTy[dst]));
              if (mirIsVec256(mod, fn.valTy[dst])) {
                this.valLocalHi[dst] = this.allocLoc(WT_V128);
              }
            }
          }
          ii = fn.instNext[ii];
        }
      }
    }

    // Scratch locals
    if (fn.blkCount > 0 && !isSingleStraight && !useStructured) this.pcLocal = this.allocLoc(WT_I32);
    if (this.usesShadowStack) this.savedSpLocal = this.allocLoc(WT_I64 if isFlat64() else WT_I32);
    this.scrI32 = this.allocLoc(WT_I32);
    this.scrI32_2 = this.allocLoc(WT_I32);
    this.scrI64 = this.allocLoc(WT_I64);
    this.scrI64_2 = this.allocLoc(WT_I64);
    if (needScrI64_3) this.scrI64_3 = this.allocLoc(WT_I64);
    this.scrF32 = this.allocLoc(WT_F32);
    this.scrF64 = this.allocLoc(WT_F64);
    if (needV128) {
      this.scrV128 = this.allocLoc(WT_V128);
      this.scrV128_2 = this.allocLoc(WT_V128);
      this.scrV128_3 = this.allocLoc(WT_V128);
    }

    // Parallel copy temps (when any block has >1 block param).
    if (maxEdgeArgs > 1) {
      this.pCopyCount = maxEdgeArgs;
      for (let bk = 0; bk < 5; bk += 1) {
        if (needBucket[bk] != 0) {
          let wt = this.bucketWt(bk);
          let base = this.allocLoc(wt);
          for (let ti = 1; ti < maxEdgeArgs; ti += 1) {
            this.allocLoc(wt);
          }
          this.pCopyBase[bk] = base;
        }
      }
    }
    let extraCount = this.extraLocCount;
    let locWts = this.locWts;
    this.totalLocals = fn.paramCount + extraCount;

    // 3. Emit function body into this.b.
    if (this.sharedMem && this.tidFnIdx >= 0 && this.spLimitGlobalIdx >= 0) {
      let b = this.b;
      this.globalGet(this.spGlobalIdx);
      b.writeByte(0x45); // i32.eqz
      b.writeByte(0x04); b.writeByte(0x40); // if (void)
      this.i32Const(this.stackBase);
      b.writeByte(0x10); emitU32(b, this.tidFnIdx); // call host_thread_id
      this.i32Const(65536);
      b.writeByte(0x6c); // i32.mul
      b.writeByte(0x6a); // i32.add
      this.globalSet(this.spGlobalIdx);
      this.globalGet(this.spGlobalIdx);
      this.i32Const(65536);
      b.writeByte(0x6a); // i32.add
      this.globalSet(this.spLimitGlobalIdx);
      b.writeByte(0x0b); // end if
    }
    if (this.sharedMem && this.sharedGlobalsInitFlagAddr >= 0 && this.hasNonZeroSharedGlobal && fn.linkage == LINK_EXPORT) {
      let b = this.b;
      let flagAddr = this.sharedGlobalsInitFlagAddr;
      // Fast check: i32.atomic.load(flagAddr) != 2
      this.i32Const(flagAddr);
      b.writeByte(0xfe); b.writeByte(0x10); b.writeByte(0x02); b.writeByte(0x00);
      this.i32Const(2);
      b.writeByte(0x47); // i32.ne
      b.writeByte(0x04); b.writeByte(0x40); // if (void)
      // Try claiming init ownership: cmpxchg(flagAddr, 0, 1) == 0
      this.i32Const(flagAddr);
      this.i32Const(0);
      this.i32Const(1);
      b.writeByte(0xfe); b.writeByte(0x48); b.writeByte(0x02); b.writeByte(0x00);
      b.writeByte(0x45); // i32.eqz
      b.writeByte(0x04); b.writeByte(0x40); // if (won init)
      for (let gi = 0; gi < mod.globalCount; gi += 1) {
        if (isSharedLinearGlobal(mod, this.structToGcTypeIdx, this.sharedMem, gi)) {
          unsafe {
            let initK = mod.globalInitKind[gi] as i32;
            let initB = mod.globalInitBits[gi];
            if (initK != 0 && initB != (0 as i64)) {
              let wtCode = mirWasmValTypeCode(mod, this.structToGcTypeIdx, mod.globalTy[gi]);
              this.i32Const(this.sharedGlobalsBase + gi * 8);
              if (wtCode == WT_F64) {
                b.writeByte(0x44);
                b.writeF64(bitsToF64(initB) if initK == 2 else (initB as f64));
                b.writeByte(0x39); b.writeByte(0x03); b.writeByte(0x00); // f64.store align=8
              } else if (wtCode == WT_F32) {
                b.writeByte(0x43);
                b.writeF32(bitsToF64(initB) if initK == 2 else (initB as f64));
                b.writeByte(0x38); b.writeByte(0x02); b.writeByte(0x00); // f32.store align=4
              } else if (wtCode == WT_I64) {
                b.writeByte(0x42);
                emitI64(b, initB if initK == 1 else (0 as i64));
                b.writeByte(0x37); b.writeByte(0x03); b.writeByte(0x00); // i64.store align=8
              } else {
                this.i32Const((initB as i32) if initK == 1 else 0);
                b.writeByte(0x36); b.writeByte(0x02); b.writeByte(0x00); // i32.store align=4
              }
            }
          }
        }
      }
      // Publish done state: i32.atomic.store(flagAddr, 2)
      this.i32Const(flagAddr);
      this.i32Const(2);
      b.writeByte(0xfe); b.writeByte(0x17); b.writeByte(0x02); b.writeByte(0x00);
      b.writeByte(0x05); // else (wait until winner finishes)
      b.writeByte(0x03); b.writeByte(0x40); // loop
      this.i32Const(flagAddr);
      b.writeByte(0xfe); b.writeByte(0x10); b.writeByte(0x02); b.writeByte(0x00);
      this.i32Const(2);
      b.writeByte(0x47); // i32.ne
      b.writeByte(0x0d); emitU32(b, 0); // br_if loop
      b.writeByte(0x0b); // end loop
      b.writeByte(0x0b); // end if (won init)
      b.writeByte(0x0b); // end if (!= 2)
    }
    if (this.usesShadowStack) {
      this.globalGet(this.spGlobalIdx);
      this.localSet(this.savedSpLocal);
    }

    if (fn.blkCount == 0) {
      if (fn.retTy != TY_MIR_VOID) this.b.writeByte(0x00); // unreachable
    } else if (isSingleStraight) {
      this.emitBlockContents(0, false);
    } else if (useStructured) {
      this.emitStructuredTree(0);
      if (fn.retTy != TY_MIR_VOID && mod.tyKind[fn.retTy] != MIR_TY_VOID) {
        this.b.writeByte(0x00); // unreachable after void structured blocks
      }
    } else {
      // Multi-block structured loop dispatcher.
      this.i32Const(0);
      this.localSet(this.pcLocal);
      this.b.writeByte(0x03); this.b.writeByte(0x40); // loop $dispatch
      if (fn.blkCount <= 128) {
        let n = fn.blkCount;
        // Nested blocks: innermost = block 0, outermost = block n-1
        for (let i = 0; i < n; i += 1) {
          this.b.writeByte(0x02); this.b.writeByte(0x40);
        }
        this.localGet(this.pcLocal);
        this.b.writeByte(0x0e); // br_table
        emitU32(this.b, n);
        for (let i = 0; i < n; i += 1) emitU32(this.b, i);
        emitU32(this.b, 0); // default -> block 0
        for (let i = 0; i < n; i += 1) {
          this.b.writeByte(0x0b); // end block i
          this.dispatchDepth = n - 1 - i;
          this.emitBlockContents(i, true);
        }
      } else {
        this.emitBinaryDispatch(0, fn.blkCount, 0);
      }
      this.b.writeByte(0x0b); // end loop $dispatch
      this.b.writeByte(0x00); // unreachable
    }
    this.b.writeByte(0x0b); // end function

    // 4. Assemble RLE local declarations + body bytes.
    let out = this.outBuf;
    out.clear();
    let grpCount = 0;
    let gi = 0;
    while (gi < extraCount) {
      let wt = locWts[gi];
      while (gi < extraCount && locWts[gi] == wt) gi += 1;
      grpCount += 1;
    }
    emitU32(out, grpCount);
    gi = 0;
    while (gi < extraCount) {
      let wt = locWts[gi];
      let run = 0;
      while (gi < extraCount && locWts[gi] == wt) { run += 1; gi += 1; }
      emitU32(out, run);
      emitWasmValTypeCode(out, wt);
    }
    this.localsHeaderLen = out.len as i32;
    out.writeBytes(this.b.data, this.b.len);
    return out; }
  }

  private prepareStructuredCfg(): bool {
    let fn = this.fn;
    let n = fn.blkCount;
    if (n <= 1) return false;
    if (fn.cfgDirty != 0 || fn.rpoCount <= 0) mirAnalyzeFunc(fn);
    let rpoCount = fn.rpoCount;
    if (rpoCount <= 0) return false;

    unsafe { let fwdInCount = scratchAlloc((n as usize) * 4) as i32*;
    let isLoopHdr = scratchAlloc(n as usize) as u8*;
    let isMerge = scratchAlloc(n as usize) as u8*;
    for (let i = 0; i < n; i += 1) {
      fwdInCount[i] = 0;
      isLoopHdr[i] = 0 as u8;
      isMerge[i] = 0 as u8;
    }

    // Pass 1: reducibility check, loop headers, forward in-degree (without deduplicating br edges).
    for (let ri = 0; ri < rpoCount; ri += 1) {
      let bi = fn.rpo[ri];
      let biRpo = fn.rpoPos[bi];
      let top = fn.blkTermOp[bi];
      if (top == TERM_JMP) {
        let tgt = fn.blkSucc0[bi];
        if (tgt >= 0 && tgt < n && fn.rpoPos[tgt] >= 0) {
          if (fn.rpoPos[tgt] <= biRpo) {
            if (!mirDominates(fn, tgt, bi)) return false;
            isLoopHdr[tgt] = 1 as u8;
          } else {
            fwdInCount[tgt] += 1;
          }
        }
      } else if (top == TERM_BR) {
        let s0 = fn.blkSucc0[bi];
        if (s0 >= 0 && s0 < n && fn.rpoPos[s0] >= 0) {
          if (fn.rpoPos[s0] <= biRpo) {
            if (!mirDominates(fn, s0, bi)) return false;
            isLoopHdr[s0] = 1 as u8;
          } else {
            fwdInCount[s0] += 1;
          }
        }
        let s1 = fn.blkSucc1[bi];
        if (s1 >= 0 && s1 < n && fn.rpoPos[s1] >= 0) {
          if (fn.rpoPos[s1] <= biRpo) {
            if (!mirDominates(fn, s1, bi)) return false;
            isLoopHdr[s1] = 1 as u8;
          } else {
            fwdInCount[s1] += 1;
          }
        }
      } else if (top == TERM_SWITCH) {
        let defBlk = fn.blkSucc0[bi];
        if (defBlk >= 0 && defBlk < n && fn.rpoPos[defBlk] >= 0) {
          if (fn.rpoPos[defBlk] <= biRpo) {
            if (!mirDominates(fn, defBlk, bi)) return false;
            isLoopHdr[defBlk] = 1 as u8;
          } else {
            fwdInCount[defBlk] += 1;
            isMerge[defBlk] = 1 as u8;
          }
        }
        let swStart = fn.blkSwitchStart[bi];
        let swCount = fn.blkSwitchCount[bi];
        for (let k = 0; k < swCount; k += 1) {
          let tgt = fn.switchTargets[swStart + k];
          if (tgt >= 0 && tgt < n && fn.rpoPos[tgt] >= 0) {
            if (fn.rpoPos[tgt] <= biRpo) {
              if (!mirDominates(fn, tgt, bi)) return false;
              isLoopHdr[tgt] = 1 as u8;
            } else {
              fwdInCount[tgt] += 1;
              isMerge[tgt] = 1 as u8;
            }
          }
        }
      }
    }

    // Pass 2: mark merge nodes and count merge children per idom.
    let mcCount = scratchAlloc((n as usize) * 4) as i32*;
    for (let i = 0; i < n; i += 1) mcCount[i] = 0;
    let totalMergeChildren = 0;
    for (let ri = 1; ri < rpoCount; ri += 1) {
      let b = fn.rpo[ri];
      if (fwdInCount[b] >= 2) isMerge[b] = 1 as u8;
      if (isMerge[b] != (0 as u8)) {
        let d = fn.blkIdom[b];
        if (d < 0 || d >= n || d == b) return false;
        mcCount[d] += 1;
        totalMergeChildren += 1;
      }
    }

    // Pass 3: CSR mergeChildPool filled in descending rpoPos order (outermost first, innermost last).
    let mStart = scratchAlloc((n as usize) * 4) as i32*;
    let mCount = scratchAlloc((n as usize) * 4) as i32*;
    let cursor = scratchAlloc((n as usize) * 4) as i32*;
    let off = 0;
    for (let i = 0; i < n; i += 1) {
      mStart[i] = off;
      mCount[i] = mcCount[i];
      cursor[i] = off;
      off += mcCount[i];
    }
    let pool = scratchAlloc(((totalMergeChildren + 1) as usize) * 4) as i32*;
    let ri = rpoCount - 1;
    while (ri >= 1) {
      let b = fn.rpo[ri];
      if (isMerge[b] != (0 as u8)) {
        let d = fn.blkIdom[b];
        let pos = cursor[d];
        pool[pos] = b;
        cursor[d] = pos + 1;
      }
      ri -= 1;
    }

    let blkDepth = scratchAlloc((n as usize) * 4) as i32*;
    let loopDepth = scratchAlloc((n as usize) * 4) as i32*;
    for (let i = 0; i < n; i += 1) {
      blkDepth[i] = -1;
      loopDepth[i] = -1;
    }

    this.structIsMerge = isMerge;
    this.structIsLoopHdr = isLoopHdr;
    this.structBlkDepth = blkDepth;
    this.structLoopDepth = loopDepth;
    this.mergeChildStart = mStart;
    this.mergeChildCount = mCount;
    this.mergeChildPool = pool; }
    this.structDepth = 0;
    return true;
  }

  private emitStructuredLabelDepth(srcBlk: i32, tgtBlk: i32): i32 {
    unsafe { if (this.fn.rpoPos[tgtBlk] <= this.fn.rpoPos[srcBlk]) {
      return this.structDepth - this.structLoopDepth[tgtBlk];
    }
    return this.structDepth - this.structBlkDepth[tgtBlk]; }
  }

  private emitStructuredBranch(srcBlk: i32, tgtBlk: i32, argStart: i32, argCount: i32): void {
    this.emitEdgeCopies(tgtBlk, argStart, argCount);
    unsafe { if (tgtBlk < 0 || tgtBlk >= this.fn.blkCount || this.fn.rpoPos[tgtBlk] < 0) {
      this.b.writeByte(0x00); // unreachable
      return;
    }
    if (this.fn.rpoPos[tgtBlk] <= this.fn.rpoPos[srcBlk]) {
      let d = this.structDepth - this.structLoopDepth[tgtBlk];
      this.b.writeByte(0x0c); emitU32(this.b, d);
      return;
    }
    if (this.structIsMerge[tgtBlk] != (0 as u8)) {
      let d = this.structDepth - this.structBlkDepth[tgtBlk];
      this.b.writeByte(0x0c); emitU32(this.b, d);
      return;
    } }
    this.emitStructuredTree(tgtBlk);
  }

  private recordInstLoc(ii: i32): void {
    if (!this.emitLineMap) return;
    let locId = this.fn.getInstLocId(ii);
    if (locId <= 0 || locId >= this.mod.locCount) return;
    unsafe { let line = this.mod.locLine[locId];
    if (line <= 0 || line == this.lastLine) return;
    let col = this.mod.locCol[locId];
    if (col < 0) col = 0;
    let idx = this.lineCount;
    if (idx + 1 > this.lineCap) {
      let nc = (this.lineCap * 2) if this.lineCap >= 16 else 16;
      this.lineOffs = growI32Scratch(this.lineOffs, idx, nc);
      this.lineNums = growI32Scratch(this.lineNums, idx, nc);
      this.lineCols = growI32Scratch(this.lineCols, idx, nc);
      this.lineCap = nc;
    }
    this.lineOffs[idx] = this.b.len as i32;
    this.lineNums[idx] = line;
    this.lineCols[idx] = col;
    this.lineCount = idx + 1;
    this.lastLine = line;
    if (this.declLine == 0) this.declLine = line; }
  }

  private findTailCallInst(bi: i32): i32 {
    if (!this.tailCallEnabled || this.usesShadowStack) return -1;
    let fn = this.fn;
    unsafe { if (fn.blkTermOp[bi] != TERM_RET) return -1; }
    let last = -1;
    unsafe { let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      let op = fn.instOp[ii] as i32;
      if (op != MIR_OP_NOP && op != MIR_OP_PROVED_GUARD) {
        last = ii;
      }
      ii = fn.instNext[ii];
    } }
    if (last < 0) return -1;
    unsafe { let lop = fn.instOp[last] as i32;
    if (lop != MIR_OP_CALL && lop != MIR_OP_CALL_INDIRECT) return -1;
    let mod = this.mod;
    let fnIsVoid = fn.retTy == TY_MIR_VOID || mod.tyKind[fn.retTy] == MIR_TY_VOID;
    let callTy = fn.instTy[last];
    let callIsVoid = callTy == TY_MIR_VOID || mod.tyKind[callTy] == MIR_TY_VOID;
    if (fnIsVoid) {
      if (!callIsVoid) return -1;
    } else {
      if (callIsVoid) return -1;
      if (fn.instDstVal[last] != fn.blkRetVal[bi]) return -1;
      if (this.valTypeCode(callTy) != this.valTypeCode(fn.retTy)) return -1;
    }
    if (lop == MIR_OP_CALL) {
      let calleeIdx = fn.instExtra[last];
      if (calleeIdx < 0 || calleeIdx >= mod.fnCount) return -1;
      let callee = mod.getFunc(calleeIdx);
      let cIsVoid = callee.retTy == TY_MIR_VOID || mod.tyKind[callee.retTy] == MIR_TY_VOID;
      if (cIsVoid != fnIsVoid) return -1;
      if (!fnIsVoid && this.valTypeCode(callee.retTy) != this.valTypeCode(fn.retTy)) return -1;
    } }
    return last;
  }

  private emitTailCall(ii: i32): void {
    let fn = this.fn;
    let mod = this.mod;
    let b = this.b;
    this.recordInstLoc(ii);
    unsafe { let op = fn.instOp[ii] as i32;
    let ast = fn.instArgStart[ii];
    let ac = fn.instArgCount[ii] as i32;
    let ex = fn.instExtra[ii];
    if (op == MIR_OP_CALL) {
      for (let k = 0; k < ac; k += 1) {
        this.emitLoadVal(fn.argPool[ast + k]);
      }
      let targetWasm = this.fnMap[ex] if (ex >= 0 && ex < mod.fnCount) else ex;
      b.writeByte(0x12); // return_call
      emitU32(b, targetWasm);
      return;
    }
    // MIR_OP_CALL_INDIRECT
    for (let k = 1; k < ac; k += 1) {
      this.emitLoadVal(fn.argPool[ast + k]);
    }
    this.emitLoadVal(fn.argPool[ast]); // table index
    b.writeByte(0x13); // return_call_indirect
    emitU32(b, ex); }
    b.writeByte(0x00);
  }

  private emitStructuredNode(bi: i32): void {
    let fn = this.fn;
    let b = this.b;
    let tailIi = this.findTailCallInst(bi);
    unsafe { let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      if (ii == tailIi) {
        this.emitTailCall(ii);
        return;
      }
      this.emitInst(ii);
      ii = fn.instNext[ii];
    }
    let top = fn.blkTermOp[bi];
    if (top == TERM_JMP) {
      this.emitStructuredBranch(bi, fn.blkSucc0[bi], fn.blkArg0Start[bi], fn.blkArg0Count[bi]);
      return;
    }
    if (top == TERM_BR) {
      let cv = fn.blkCondVal[bi];
      this.emitLoadVal(cv);
      b.writeByte(0x04); b.writeByte(0x40); // if (void)
      this.structDepth += 1;
      this.emitStructuredBranch(bi, fn.blkSucc0[bi], fn.blkArg0Start[bi], fn.blkArg0Count[bi]);
      b.writeByte(0x05); // else
      this.emitStructuredBranch(bi, fn.blkSucc1[bi], fn.blkArg1Start[bi], fn.blkArg1Count[bi]);
      b.writeByte(0x0b); // end if
      this.structDepth -= 1;
      return;
    }
    if (top == TERM_SWITCH) {
      let cv = fn.blkCondVal[bi];
      let swStart = fn.blkSwitchStart[bi];
      let swCount = fn.blkSwitchCount[bi];
      let is64 = mirIsI64(this.mod, fn.valTy[cv]);
      let defBlk = fn.blkSucc0[bi];
      let defOk = defBlk >= 0 && defBlk < fn.blkCount && fn.rpoPos[defBlk] >= 0;

      if (!is64 && swCount >= 4 && defOk) {
        let minV: i64 = fn.switchVals[swStart];
        let maxV: i64 = minV;
        let allOk = true;
        for (let k = 0; k < swCount; k += 1) {
          let v = fn.switchVals[swStart + k];
          let t = fn.switchTargets[swStart + k];
          if (t < 0 || t >= fn.blkCount || fn.rpoPos[t] < 0) {
            allOk = false;
            break;
          }
          if (v < minV) minV = v;
          if (v > maxV) maxV = v;
        }
        let span64 = maxV - minV;
        if (allOk && span64 >= (0 as i64) && span64 <= (256 as i64) && span64 <= ((swCount * 4 + 16) as i64)) {
          let span = span64 as i32;
          let tblLen = span + 1;
          let tbl = scratchAlloc((tblLen as usize) * 4) as i32*;
          let seen = scratchAlloc(tblLen as usize) as u8*;
          let defDepth = this.emitStructuredLabelDepth(bi, defBlk);
          for (let j = 0; j < tblLen; j += 1) {
            tbl[j] = defDepth;
            seen[j] = 0 as u8;
          }
          for (let k = 0; k < swCount; k += 1) {
            let idx = (fn.switchVals[swStart + k] - minV) as i32;
            if (seen[idx] == (0 as u8)) {
              seen[idx] = 1 as u8;
              tbl[idx] = this.emitStructuredLabelDepth(bi, fn.switchTargets[swStart + k]);
            }
          }
          this.emitLoadVal(cv);
          if (minV != (0 as i64)) {
            this.i32Const(minV as i32);
            b.writeByte(0x6b); // i32.sub
          }
          b.writeByte(0x0e); // br_table
          emitU32(b, tblLen);
          for (let j = 0; j < tblLen; j += 1) emitU32(b, tbl[j]);
          emitU32(b, defDepth);
          return;
        }
      }

      for (let k = 0; k < swCount; k += 1) {
        this.emitLoadVal(cv);
        if (is64) {
          this.i64Const(fn.switchVals[swStart + k]);
          b.writeByte(0x51); // i64.eq
        } else {
          this.i32Const(fn.switchVals[swStart + k] as i32);
          b.writeByte(0x46); // i32.eq
        }
        b.writeByte(0x04); b.writeByte(0x40); // if (void)
        this.structDepth += 1;
        this.emitStructuredBranch(bi, fn.switchTargets[swStart + k], 0, 0);
        b.writeByte(0x0b); // end if
        this.structDepth -= 1;
      }
      this.emitStructuredBranch(bi, defBlk, 0, 0);
      return;
    }
    if (top == TERM_RET) {
      let rv = fn.blkRetVal[bi];
      if (this.usesShadowStack) {
        this.localGet(this.savedSpLocal);
        this.globalSet(this.spGlobalIdx);
      }
      if (fn.retTy != TY_MIR_VOID && this.mod.tyKind[fn.retTy] != MIR_TY_VOID) {
        this.emitLoadVal(rv);
      }
      b.writeByte(0x0f); // return
      return;
    }
    if (top == TERM_UNREACHABLE) {
      b.writeByte(0x00);
      return;
    } }
    b.writeByte(0x00);
  }

  private emitStructuredTree(startBlk: i32): void {
    let b = this.b;
    let cur = startBlk;
    while (cur >= 0) {
      unsafe { let isLoop = this.structIsLoopHdr[cur] != (0 as u8);
      if (isLoop) {
        b.writeByte(0x03); b.writeByte(0x40); // loop $cur
        this.structDepth += 1;
        this.structLoopDepth[cur] = this.structDepth;
      }
      let mStart = this.mergeChildStart[cur];
      let mCount = this.mergeChildCount[cur];
      // Open blocks outermost (largest rpoPos, idx 0) -> innermost (smallest rpoPos, idx mCount-1)
      for (let i = 0; i < mCount; i += 1) {
        let mc = this.mergeChildPool[mStart + i];
        b.writeByte(0x02); b.writeByte(0x40); // block $mc
        this.structDepth += 1;
        this.structBlkDepth[mc] = this.structDepth;
      }
      this.emitStructuredNode(cur);
      if (mCount == 0) {
        if (isLoop) {
          b.writeByte(0x0b); // end loop $cur
          this.structLoopDepth[cur] = -1;
          this.structDepth -= 1;
        }
        return;
      }
      // Close innermost -> idx 1 recursively
      let i = mCount - 1;
      while (i >= 1) {
        let mc = this.mergeChildPool[mStart + i];
        b.writeByte(0x0b); // end block $mc
        this.structBlkDepth[mc] = -1;
        this.structDepth -= 1;
        this.emitStructuredTree(mc);
        i -= 1;
      }
      // Close outermost (idx 0)
      let lastMc = this.mergeChildPool[mStart];
      b.writeByte(0x0b); // end block $lastMc
      this.structBlkDepth[lastMc] = -1;
      this.structDepth -= 1;
      if (isLoop) {
        this.emitStructuredTree(lastMc);
        b.writeByte(0x0b); // end loop $cur
        this.structLoopDepth[cur] = -1;
        this.structDepth -= 1;
        return;
      }
      // Tail-loop on outermost merge child (zero host stack growth on sequential chains!)
      cur = lastMc; }
    }
  }

  private emitBinaryDispatch(lo: i32, hi: i32, curDepth: i32): void {
    let b = this.b;
    if (hi - lo == 1) {
      this.dispatchDepth = curDepth;
      this.emitBlockContents(lo, true);
      return;
    }
    let mid = (lo + hi) >> 1;
    this.localGet(this.pcLocal);
    this.i32Const(mid);
    b.writeByte(0x48); // i32.lt_s
    b.writeByte(0x04); b.writeByte(0x40); // if
    this.emitBinaryDispatch(lo, mid, curDepth + 1);
    b.writeByte(0x05); // else
    this.emitBinaryDispatch(mid, hi, curDepth + 1);
    b.writeByte(0x0b); // end if
  }

  private emitEdgeCopies(targetBlk: i32, argStart: i32, argCount: i32): void {
    let fn = this.fn;
    let mod = this.mod;
    if (argCount <= 0 || targetBlk < 0 || targetBlk >= fn.blkCount) return;
    unsafe { let pStart = fn.blkParamStart[targetBlk];
    let pCount = fn.blkParamCount[targetBlk];
    let n = argCount if argCount < pCount else pCount;
    if (n <= 0) return;
    if (n == 1) {
      let src = fn.argPool[argStart];
      let dst = fn.argPool[pStart];
      let isV256 = mirIsVec256(mod, fn.valTy[dst]) && this.valLocalHi[dst] >= 0;
      if (!isV256 && src >= 0 && dst >= 0 && this.valLocal[src] >= 0 && this.valLocal[src] == this.valLocal[dst]) {
        return;
      }
      this.emitLoadVal(src);
      this.emitStoreVal(dst);
      if (isV256) {
        if (this.valLocalHi[src] >= 0) this.localGet(this.valLocalHi[src]);
        else this.emitZeroV128();
        this.localSet(this.valLocalHi[dst]);
      }
      return;
    }
    // Parallel copy: stash all sources in typed temps first, then assign to destinations.
    let tmpLocs = scratchAlloc(((n + 1) as usize) * 4) as i32*;
    let tmpLocsHi = scratchAlloc(((n + 1) as usize) * 4) as i32*;
    for (let i = 0; i < n; i += 1) {
      let src = fn.argPool[argStart + i];
      let dst = fn.argPool[pStart + i];
      let wtC = this.valTypeCode(fn.valTy[dst]);
      let tl = this.allocLoc(wtC) if wtC < 0 else (this.pCopyBase[this.wtBucket(wtC)] + i);
      tmpLocs[i] = tl;
      tmpLocsHi[i] = -1;
      this.emitLoadVal(src);
      this.localSet(tl);
      if (mirIsVec256(mod, fn.valTy[dst]) && this.valLocalHi[dst] >= 0) {
        let th = this.allocLoc(WT_V128);
        tmpLocsHi[i] = th;
        if (this.valLocalHi[src] >= 0) this.localGet(this.valLocalHi[src]);
        else this.emitZeroV128();
        this.localSet(th);
      }
    }
    for (let i = 0; i < n; i += 1) {
      let dst = fn.argPool[pStart + i];
      this.localGet(tmpLocs[i]);
      this.emitStoreVal(dst);
      if (tmpLocsHi[i] >= 0 && this.valLocalHi[dst] >= 0) {
        this.localGet(tmpLocsHi[i]);
        this.localSet(this.valLocalHi[dst]);
      }
    } }
  }

  private emitBlockContents(bi: i32, isMultiBlock: bool): void {
    let fn = this.fn;
    let b = this.b;
    let tailIi = this.findTailCallInst(bi);
    unsafe { let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      if (ii == tailIi) {
        this.emitTailCall(ii);
        return;
      }
      this.emitInst(ii);
      ii = fn.instNext[ii];
    }
    let top = fn.blkTermOp[bi];
    if (top == TERM_JMP) {
      let s0 = fn.blkSucc0[bi];
      this.emitEdgeCopies(s0, fn.blkArg0Start[bi], fn.blkArg0Count[bi]);
      this.i32Const(s0);
      this.localSet(this.pcLocal);
      b.writeByte(0x0c); emitU32(b, this.dispatchDepth);
      return;
    }
    if (top == TERM_BR) {
      let cv = fn.blkCondVal[bi];
      let s0 = fn.blkSucc0[bi];
      let s1 = fn.blkSucc1[bi];
      this.emitLoadVal(cv);
      b.writeByte(0x04); b.writeByte(0x40);
      this.emitEdgeCopies(s0, fn.blkArg0Start[bi], fn.blkArg0Count[bi]);
      this.i32Const(s0);
      this.localSet(this.pcLocal);
      b.writeByte(0x0c); emitU32(b, this.dispatchDepth + 1);
      b.writeByte(0x05);
      this.emitEdgeCopies(s1, fn.blkArg1Start[bi], fn.blkArg1Count[bi]);
      this.i32Const(s1);
      this.localSet(this.pcLocal);
      b.writeByte(0x0c); emitU32(b, this.dispatchDepth + 1);
      b.writeByte(0x0b);
      return;
    }
    if (top == TERM_SWITCH) {
      let cv = fn.blkCondVal[bi];
      let swStart = fn.blkSwitchStart[bi];
      let swCount = fn.blkSwitchCount[bi];
      let is64 = mirIsI64(this.mod, fn.valTy[cv]);
      for (let k = 0; k < swCount; k += 1) {
        this.emitLoadVal(cv);
        if (is64) {
          this.i64Const(fn.switchVals[swStart + k]);
          b.writeByte(0x51); // i64.eq
        } else {
          this.i32Const(fn.switchVals[swStart + k] as i32);
          b.writeByte(0x46); // i32.eq
        }
        b.writeByte(0x04); b.writeByte(0x40);
        this.i32Const(fn.switchTargets[swStart + k]);
        this.localSet(this.pcLocal);
        b.writeByte(0x0c); emitU32(b, this.dispatchDepth + 1);
        b.writeByte(0x0b);
      }
      this.i32Const(fn.blkSucc0[bi]);
      this.localSet(this.pcLocal);
      b.writeByte(0x0c); emitU32(b, this.dispatchDepth);
      return;
    }
    if (top == TERM_RET) {
      let rv = fn.blkRetVal[bi];
      if (this.usesShadowStack) {
        this.localGet(this.savedSpLocal);
        this.globalSet(this.spGlobalIdx);
      }
      if (fn.retTy != TY_MIR_VOID && this.mod.tyKind[fn.retTy] != MIR_TY_VOID) {
        this.emitLoadVal(rv);
      }
      if (isMultiBlock) b.writeByte(0x0f); // explicit return
      return;
    }
    if (top == TERM_UNREACHABLE) {
      b.writeByte(0x00);
      return;
    } }
    if (isMultiBlock) {
      b.writeByte(0x00);
    }
  }

  private emitInst(ii: i32): void {
    let fn = this.fn;
    let mod = this.mod;
    let b = this.b;
    unsafe { let op = fn.instOp[ii] as i32;
    let ty = fn.instTy[ii];
    let dst = fn.instDstVal[ii];
    let ast = fn.instArgStart[ii];
    let ac = fn.instArgCount[ii] as i32;
    let ex = fn.instExtra[ii];
    let imm = fn.instImm64[ii];
    this.recordInstLoc(ii);

    switch (op) {
      case MIR_OP_NOP:
      case MIR_OP_PROVED_GUARD:
        return;

      case MIR_OP_CONST_INT: {
        if (mirIsI64(mod, ty)) this.i64Const(imm);
        else this.i32Const(imm as i32);
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_CONST_BOOL: {
        this.i32Const(1 if imm != (0 as i64) else 0);
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_CONST_FLOAT: {
        if (mirIsF32(mod, ty)) emitF32ConstBits(b, imm);
        else emitF64ConstBits(b, imm);
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_CONST_NULL: {
        let gcIdx = this.gcTypeIdxForType(ty);
        if (gcIdx >= 0) {
          b.writeByte(0xd0); // ref.null $t
          emitI32(b, gcIdx);
        } else {
          this.ptrConst(0);
        }
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_STR_ADDR: {
        this.ptrConst(imm as i32);
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_FN_ADDR: {
        let origIdx = imm as i32;
        let mapped = this.fnMap[origIdx] if (origIdx >= 0 && origIdx < mod.fnCount) else origIdx;
        if (mirIsI64(mod, ty)) this.i64Const(mapped as i64);
        else this.i32Const(mapped);
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_COPY: {
        if (ac >= 1) this.emitLoadVal(fn.argPool[ast]);
        else this.emitZero(ty);
        this.emitStoreVal(dst);
        if (mirIsVec256(mod, ty) && this.valLocalHi[dst] >= 0) {
          if (ac >= 1 && this.valLocalHi[fn.argPool[ast]] >= 0) this.localGet(this.valLocalHi[fn.argPool[ast]]);
          else this.emitZeroV128();
          this.localSet(this.valLocalHi[dst]);
        }
        return;
      }
      case MIR_OP_SELECT:
      case MIR_OP_SELECT_CT: {
        if (ac >= 3) {
          this.emitLoadVal(fn.argPool[ast + 1]); // trueVal
          this.emitLoadVal(fn.argPool[ast + 2]); // falseVal
          this.emitLoadVal(fn.argPool[ast]);     // cond
          b.writeByte(0x1b); // select
        } else {
          this.emitZero(ty);
        }
        this.emitStoreVal(dst);
        return;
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
        let is64 = mirIsI64(mod, ty);
        let isTrapOvf = (op == MIR_OP_ADD || op == MIR_OP_SUB || op == MIR_OP_MUL) &&
          instOvfMode(fn.instFlags[ii] as i32) == OVF_TRAP &&
          mirIsSignedInt(mod, ty) &&
          (is64 || (ty >= 0 && ty < mod.tyCount && mod.tyKind[ty] == MIR_TY_INT && mod.tyBits[ty] == 32));
        if (isTrapOvf) {
          if (!is64) {
            // Signed i32 overflow check via exact i64 arithmetic
            this.emitLoadVal(fn.argPool[ast]);
            b.writeByte(0xac); // i64.extend_i32_s
            this.emitLoadVal(fn.argPool[ast + 1]);
            b.writeByte(0xac); // i64.extend_i32_s
            if (op == MIR_OP_ADD) b.writeByte(0x7c);      // i64.add
            else if (op == MIR_OP_SUB) b.writeByte(0x7d); // i64.sub
            else b.writeByte(0x7e);                       // i64.mul
            this.localTee(this.scrI64);
            this.i64Const(-2147483648 as i64);
            b.writeByte(0x53); // i64.lt_s
            this.localGet(this.scrI64);
            this.i64Const(2147483647 as i64);
            b.writeByte(0x55); // i64.gt_s
            b.writeByte(0x72); // i32.or
            b.writeByte(0x04); b.writeByte(0x40); // if void
            b.writeByte(0x00); // unreachable (signed i32 overflow trap)
            b.writeByte(0x0b); // end
            this.localGet(this.scrI64);
            b.writeByte(0xa7); // i32.wrap_i64
            this.emitStoreVal(dst);
            return;
          }
          // Signed i64 two's-complement overflow checks
          this.emitLoadVal(fn.argPool[ast]);
          this.localTee(this.scrI64);
          this.emitLoadVal(fn.argPool[ast + 1]);
          this.localTee(this.scrI64_2);
          if (op == MIR_OP_ADD) {
            b.writeByte(0x7c); // i64.add
            this.localSet(this.scrI64_3);
            // ((a ^ r) & (b ^ r)) < 0
            this.localGet(this.scrI64);
            this.localGet(this.scrI64_3);
            b.writeByte(0x85); // i64.xor
            this.localGet(this.scrI64_2);
            this.localGet(this.scrI64_3);
            b.writeByte(0x85); // i64.xor
            b.writeByte(0x83); // i64.and
            this.i64Const(0 as i64);
            b.writeByte(0x53); // i64.lt_s
            b.writeByte(0x04); b.writeByte(0x40); // if void
            b.writeByte(0x00); // unreachable (signed i64 add overflow trap)
            b.writeByte(0x0b); // end
          } else if (op == MIR_OP_SUB) {
            b.writeByte(0x7d); // i64.sub
            this.localSet(this.scrI64_3);
            // ((a ^ b) & (a ^ r)) < 0
            this.localGet(this.scrI64);
            this.localGet(this.scrI64_2);
            b.writeByte(0x85); // i64.xor
            this.localGet(this.scrI64);
            this.localGet(this.scrI64_3);
            b.writeByte(0x85); // i64.xor
            b.writeByte(0x83); // i64.and
            this.i64Const(0 as i64);
            b.writeByte(0x53); // i64.lt_s
            b.writeByte(0x04); b.writeByte(0x40); // if void
            b.writeByte(0x00); // unreachable (signed i64 sub overflow trap)
            b.writeByte(0x0b); // end
          } else {
            // MUL: b != 0 && ((a == INT64_MIN && b == -1) || (r / b != a))
            b.writeByte(0x7e); // i64.mul
            this.localSet(this.scrI64_3);
            this.localGet(this.scrI64_2);
            this.i64Const(0 as i64);
            b.writeByte(0x52); // i64.ne
            b.writeByte(0x04); b.writeByte(0x40); // if b != 0
            this.localGet(this.scrI64);
            this.i64Const((1 as i64) << (63 as i64)); // INT64_MIN
            b.writeByte(0x51); // i64.eq
            this.localGet(this.scrI64_2);
            this.i64Const(-1 as i64);
            b.writeByte(0x51); // i64.eq
            b.writeByte(0x71); // i32.and
            b.writeByte(0x04); b.writeByte(0x40); // if (a == INT64_MIN && b == -1)
            b.writeByte(0x00); // unreachable (signed i64 mul overflow trap)
            b.writeByte(0x05); // else (safe to execute i64.div_s)
            this.localGet(this.scrI64_3);
            this.localGet(this.scrI64_2);
            b.writeByte(0x7f); // i64.div_s
            this.localGet(this.scrI64);
            b.writeByte(0x52); // i64.ne
            b.writeByte(0x04); b.writeByte(0x40); // if (r / b != a)
            b.writeByte(0x00); // unreachable (signed i64 mul overflow trap)
            b.writeByte(0x0b); // end if
            b.writeByte(0x0b); // end if/else
            b.writeByte(0x0b); // end if b != 0
          }
          this.localGet(this.scrI64_3);
          this.emitStoreVal(dst);
          return;
        }
        this.emitLoadVal(fn.argPool[ast]);
        this.emitLoadVal(fn.argPool[ast + 1]);
        let wop = 0;
        if (is64) {
          switch (op) {
            case MIR_OP_ADD: wop = 0x7c; break;
            case MIR_OP_SUB: wop = 0x7d; break;
            case MIR_OP_MUL: wop = 0x7e; break;
            case MIR_OP_SDIV: wop = 0x7f; break;
            case MIR_OP_UDIV: wop = 0x80; break;
            case MIR_OP_SREM: wop = 0x81; break;
            case MIR_OP_UREM: wop = 0x82; break;
            case MIR_OP_AND: wop = 0x83; break;
            case MIR_OP_OR: wop = 0x84; break;
            case MIR_OP_XOR: wop = 0x85; break;
            case MIR_OP_SHL: wop = 0x86; break;
            case MIR_OP_ASHR: wop = 0x87; break;
            case MIR_OP_LSHR: wop = 0x88; break;
            default: break;
          }
        } else {
          switch (op) {
            case MIR_OP_ADD: wop = 0x6a; break;
            case MIR_OP_SUB: wop = 0x6b; break;
            case MIR_OP_MUL: wop = 0x6c; break;
            case MIR_OP_SDIV: wop = 0x6d; break;
            case MIR_OP_UDIV: wop = 0x6e; break;
            case MIR_OP_SREM: wop = 0x6f; break;
            case MIR_OP_UREM: wop = 0x70; break;
            case MIR_OP_AND: wop = 0x71; break;
            case MIR_OP_OR: wop = 0x72; break;
            case MIR_OP_XOR: wop = 0x73; break;
            case MIR_OP_SHL: wop = 0x74; break;
            case MIR_OP_ASHR: wop = 0x75; break;
            case MIR_OP_LSHR: wop = 0x76; break;
            default: break;
          }
        }
        b.writeByte(wop);
        this.emitNarrowNormalize(ty);
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_NEG: {
        if (mirIsI64(mod, ty)) {
          this.i64Const(0 as i64);
          this.emitLoadVal(fn.argPool[ast]);
          b.writeByte(0x7d); // i64.sub
        } else {
          this.i32Const(0);
          this.emitLoadVal(fn.argPool[ast]);
          b.writeByte(0x6b); // i32.sub
          this.emitNarrowNormalize(ty);
        }
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_BITNOT: {
        this.emitLoadVal(fn.argPool[ast]);
        if (mirIsI64(mod, ty)) {
          this.i64Const(-1 as i64);
          b.writeByte(0x85); // i64.xor
        } else {
          this.i32Const(-1);
          b.writeByte(0x73); // i32.xor
          this.emitNarrowNormalize(ty);
        }
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_LNOT: {
        this.emitLoadVal(fn.argPool[ast]);
        b.writeByte(0x45); // i32.eqz
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_FADD:
      case MIR_OP_FSUB:
      case MIR_OP_FMUL:
      case MIR_OP_FDIV: {
        let is32 = mirIsF32(mod, ty);
        this.emitLoadVal(fn.argPool[ast]);
        this.emitLoadVal(fn.argPool[ast + 1]);
        let fop = 0;
        if (is32) {
          if (op == MIR_OP_FADD) fop = 0x92;
          else if (op == MIR_OP_FSUB) fop = 0x93;
          else if (op == MIR_OP_FMUL) fop = 0x94;
          else fop = 0x95;
        } else {
          if (op == MIR_OP_FADD) fop = 0xa0;
          else if (op == MIR_OP_FSUB) fop = 0xa1;
          else if (op == MIR_OP_FMUL) fop = 0xa2;
          else fop = 0xa3;
        }
        b.writeByte(fop);
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_FREM: {
        let is32 = mirIsF32(mod, ty);
        let tA = this.scrF32 if is32 else this.scrF64;
        this.emitLoadVal(fn.argPool[ast]);
        this.localTee(tA);
        this.localGet(tA);
        this.emitLoadVal(fn.argPool[ast + 1]);
        b.writeByte(0x95 if is32 else 0xa3); // div
        b.writeByte(0x8f if is32 else 0x9d); // trunc
        this.emitLoadVal(fn.argPool[ast + 1]);
        b.writeByte(0x94 if is32 else 0xa2); // mul
        b.writeByte(0x93 if is32 else 0xa1); // sub
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_FMA: {
        let is32 = mirIsF32(mod, ty);
        this.emitLoadVal(fn.argPool[ast]);
        this.emitLoadVal(fn.argPool[ast + 1]);
        b.writeByte(0x94 if is32 else 0xa2);
        this.emitLoadVal(fn.argPool[ast + 2]);
        b.writeByte(0x92 if is32 else 0xa0);
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_FNEG: {
        this.emitLoadVal(fn.argPool[ast]);
        b.writeByte(0x8c if mirIsF32(mod, ty) else 0x9a);
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_ICMP: {
        let lv = fn.argPool[ast];
        let rv = fn.argPool[ast + 1];
        if (this.isGcRefType(fn.valTy[lv]) || this.isGcRefType(fn.valTy[rv])) {
          let lDef = fn.valDefInst[lv];
          let rDef = fn.valDefInst[rv];
          let lIsNull = lDef >= 0 && (fn.instOp[lDef] as i32) == MIR_OP_CONST_NULL;
          let rIsNull = rDef >= 0 && (fn.instOp[rDef] as i32) == MIR_OP_CONST_NULL;
          if (rIsNull && !lIsNull) {
            this.emitLoadVal(lv);
            b.writeByte(0xd1); // ref.is_null
          } else if (lIsNull && !rIsNull) {
            this.emitLoadVal(rv);
            b.writeByte(0xd1); // ref.is_null
          } else if (lIsNull && rIsNull) {
            this.i32Const(1);
          } else {
            this.emitLoadVal(lv);
            this.emitLoadVal(rv);
            b.writeByte(0xd3); // ref.eq
          }
          if (ex == MIR_CC_NE) b.writeByte(0x45); // i32.eqz
          this.emitStoreVal(dst);
          return;
        }
        let is64 = mirIsI64(mod, fn.valTy[lv]);
        this.emitLoadVal(lv);
        this.emitLoadVal(rv);
        let cop = 0x46;
        if (is64) {
          switch (ex) {
            case MIR_CC_EQ: cop = 0x51; break;
            case MIR_CC_NE: cop = 0x52; break;
            case MIR_CC_SLT: cop = 0x53; break;
            case MIR_CC_ULT: cop = 0x54; break;
            case MIR_CC_SGT: cop = 0x55; break;
            case MIR_CC_UGT: cop = 0x56; break;
            case MIR_CC_SLE: cop = 0x57; break;
            case MIR_CC_ULE: cop = 0x58; break;
            case MIR_CC_SGE: cop = 0x59; break;
            case MIR_CC_UGE: cop = 0x5a; break;
            default: break;
          }
        } else {
          switch (ex) {
            case MIR_CC_EQ: cop = 0x46; break;
            case MIR_CC_NE: cop = 0x47; break;
            case MIR_CC_SLT: cop = 0x48; break;
            case MIR_CC_ULT: cop = 0x49; break;
            case MIR_CC_SGT: cop = 0x4a; break;
            case MIR_CC_UGT: cop = 0x4b; break;
            case MIR_CC_SLE: cop = 0x4c; break;
            case MIR_CC_ULE: cop = 0x4d; break;
            case MIR_CC_SGE: cop = 0x4e; break;
            case MIR_CC_UGE: cop = 0x4f; break;
            default: break;
          }
        }
        b.writeByte(cop);
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_FCMP: {
        let lv = fn.argPool[ast];
        let rv = fn.argPool[ast + 1];
        let is32 = mirIsF32(mod, fn.valTy[lv]);
        this.emitLoadVal(lv);
        this.emitLoadVal(rv);
        let cop = 0x5b if is32 else 0x61;
        switch (ex) {
          case MIR_CC_EQ: cop = 0x5b if is32 else 0x61; break;
          case MIR_CC_NE: cop = 0x5c if is32 else 0x62; break;
          case MIR_CC_SLT:
          case MIR_CC_ULT: cop = 0x5d if is32 else 0x63; break;
          case MIR_CC_SGT:
          case MIR_CC_UGT: cop = 0x5e if is32 else 0x64; break;
          case MIR_CC_SLE:
          case MIR_CC_ULE: cop = 0x5f if is32 else 0x65; break;
          case MIR_CC_SGE:
          case MIR_CC_UGE: cop = 0x60 if is32 else 0x66; break;
          default: break;
        }
        b.writeByte(cop);
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_CAST: {
        let srcV = fn.argPool[ast];
        let srcTy = fn.valTy[srcV];
        if (this.isGcRefType(srcTy) && this.isGcRefType(ty)) {
          this.emitLoadVal(srcV);
          this.emitStoreVal(dst);
          return;
        }
        let src64 = mirIsI64(mod, srcTy);
        let dst64 = mirIsI64(mod, ty);
        let srcF32 = mirIsF32(mod, srcTy);
        let srcF64 = mirIsF64(mod, srcTy);
        let dstF32 = mirIsF32(mod, ty);
        let dstF64 = mirIsF64(mod, ty);
        this.emitLoadVal(srcV);
        if (ex == CAST_SEXT) {
          if (dst64 && !src64) {
            this.emitNarrowNormalize(srcTy);
            b.writeByte(0xac); // i64.extend_i32_s
          } else {
            this.emitNarrowNormalize(srcTy);
          }
        } else if (ex == CAST_ZEXT) {
          if (dst64 && !src64) {
            this.emitNarrowNormalize(srcTy);
            b.writeByte(0xad); // i64.extend_i32_u
          } else {
            this.emitNarrowNormalize(srcTy);
          }
        } else if (ex == CAST_TRUNC) {
          if (src64 && !dst64) b.writeByte(0xa7); // i32.wrap_i64
          this.emitNarrowNormalize(ty);
        } else if (ex == CAST_SITOFP) {
          if (dstF64) b.writeByte(0xb9 if src64 else 0xb7);
          else b.writeByte(0xb4 if src64 else 0xb2);
        } else if (ex == CAST_UITOFP) {
          if (dstF64) b.writeByte(0xba if src64 else 0xb8);
          else b.writeByte(0xb5 if src64 else 0xb3);
        } else if (ex == CAST_FPTOSI) {
          if (dst64) b.writeByte(0xb0 if srcF64 else 0xae);
          else b.writeByte(0xaa if srcF64 else 0xa8);
        } else if (ex == CAST_FPTOUI) {
          if (dst64) b.writeByte(0xb1 if srcF64 else 0xaf);
          else b.writeByte(0xab if srcF64 else 0xa9);
        } else if (ex == CAST_FPEXT) {
          if (srcF32 && dstF64) b.writeByte(0xbb); // f64.promote_f32
        } else if (ex == CAST_FPTRUNC) {
          if (srcF64 && dstF32) b.writeByte(0xb6); // f32.demote_f64
        } else if (ex == CAST_BITCAST) {
          if (srcF32 && !dstF32 && !dstF64 && !dst64) b.writeByte(0xbc); // i32.reinterpret_f32
          else if (!srcF32 && !srcF64 && !src64 && dstF32) b.writeByte(0xbe); // f32.reinterpret_i32
          else if (srcF64 && dst64) b.writeByte(0xbd); // i64.reinterpret_f64
          else if (src64 && dstF64) b.writeByte(0xbf); // f64.reinterpret_i64
          else {
            let swt = mirWasmValType(mod, srcTy);
            let dwt = mirWasmValType(mod, ty);
            if (swt != dwt) {
              if (swt == WT_I32 && dwt == WT_F64) b.writeByte(0xb7);
              else if (swt == WT_I32 && dwt == WT_F32) b.writeByte(0xb2);
              else if (swt == WT_I32 && dwt == WT_I64) b.writeByte(0xad);
              else if (swt == WT_I64 && dwt == WT_I32) b.writeByte(0xa7);
              else if (swt == WT_I64 && dwt == WT_F32) b.writeByte(0xb4);
              else if (swt == WT_I64 && dwt == WT_F64) b.writeByte(0xb9);
              else if (swt == WT_F64 && dwt == WT_I32) b.writeByte(0xaa);
              else if (swt == WT_F64 && dwt == WT_F32) b.writeByte(0xb6);
              else if (swt == WT_F64 && dwt == WT_I64) b.writeByte(0xb0);
              else if (swt == WT_F32 && dwt == WT_F64) b.writeByte(0xbb);
              else if (swt == WT_F32 && dwt == WT_I64) b.writeByte(0xae);
              else if (swt == WT_F32 && dwt == WT_I32) b.writeByte(0xa8);
              else {
                this.drop();
                this.emitZero(ty);
              }
            }
          }
        } else if (ex == CAST_PTRTOINT) {
          if (!src64 && dst64) b.writeByte(0xad);
          else if (src64 && !dst64) b.writeByte(0xa7);
        } else if (ex == CAST_INTTOPTR) {
          if (src64 && !dst64) b.writeByte(0xa7);
          else if (!src64 && dst64) b.writeByte(0xad);
        }
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_GC_NEW: {
        let gcIdx = this.structToGcTypeIdx[ex] if ((this.structToGcTypeIdx as usize) != 0 && ex >= 0 && ex < mod.structCount) else -1;
        for (let k = 0; k < ac; k += 1) {
          this.emitLoadVal(fn.argPool[ast + k]);
        }
        if (gcIdx >= 0) {
          b.writeByte(0xfb);
          emitU32(b, 0); // struct.new
          emitU32(b, gcIdx);
        } else {
          for (let k = 0; k < ac; k += 1) this.drop();
          this.emitZero(ty);
        }
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_GC_GET: {
        let objV = fn.argPool[ast];
        let gcIdx = this.gcTypeIdxForType(fn.valTy[objV]);
        if (gcIdx >= 0) {
          this.emitLoadVal(objV);
          b.writeByte(0xfb);
          emitU32(b, 2); // struct.get
          emitU32(b, gcIdx);
          emitU32(b, ex);
        } else {
          this.emitZero(ty);
        }
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_GC_SET: {
        let objV = fn.argPool[ast];
        let gcIdx = this.gcTypeIdxForType(fn.valTy[objV]);
        if (gcIdx >= 0) {
          this.emitLoadVal(objV);
          this.emitLoadVal(fn.argPool[ast + 1]);
          b.writeByte(0xfb);
          emitU32(b, 5); // struct.set
          emitU32(b, gcIdx);
          emitU32(b, ex);
        }
        return;
      }
      case MIR_OP_STACK_SLOT: {
        if (dst >= 0 && dst < fn.valCount && this.slotPromoted[dst] >= 0) {
          return; // Promoted to native WASM local; zero memory traffic!
        }
        let dLoc = this.valLocal[dst];
        if (dLoc < 0) return;
        if (imm == (3 as i64)) {
          let sz = ex if ex > 0 else 8;
          this.emitRetSlotAlloc(sz, dLoc);
        } else if (imm == (4 as i64)) {
          let sz = ex if ex > 0 else 8;
          let al = (sz + 7) & ~7;
          let addr = this.staticSlotCursor[0];
          this.staticSlotCursor[0] = addr + al;
          this.ptrConst(addr);
          this.localSet(dLoc);
        } else if (imm == (2 as i64)) {
          let sz = ex if ex > 0 else 8;
          this.emitBumpAllocZero(sz, dLoc);
        } else if (imm == (1 as i64)) {
          let sz = ex if ex > 0 else 8;
          this.emitStackAllocZero(sz, dLoc);
        } else {
          let pTy = fn.valTy[dst];
          let eTy = mod.tyElem[pTy] if (pTy >= 0 && pTy < mod.tyCount && mod.tyKind[pTy] == MIR_TY_PTR) else TY_MIR_I32;
          let sz = ex if ex > 0 else mirTypeByteSize(mod, eTy);
          this.emitStackAllocZero(sz, dLoc);
        }
        return;
      }
      case MIR_OP_STACK_LOAD: {
        let sv = fn.argPool[ast];
        if (sv >= 0 && sv < fn.valCount && this.slotPromoted[sv] >= 0) {
          this.localGet(this.slotPromoted[sv]);
          this.emitStoreVal(dst);
          return;
        }
        this.emitLoadVal(sv);
        this.emitLoadOp(ty);
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_STACK_STORE: {
        let sv = fn.argPool[ast];
        let vv = fn.argPool[ast + 1];
        if (sv >= 0 && sv < fn.valCount && this.slotPromoted[sv] >= 0) {
          this.emitLoadVal(vv);
          this.localSet(this.slotPromoted[sv]);
          return;
        }
        this.emitLoadVal(sv);
        this.emitLoadVal(vv);
        this.emitStoreOp(fn.valTy[vv]);
        return;
      }
      case MIR_OP_LOAD: {
        this.emitLoadVal(fn.argPool[ast]);
        this.emitLoadOp(ty);
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_STORE: {
        this.emitLoadVal(fn.argPool[ast]);
        let vv = fn.argPool[ast + 1];
        this.emitLoadVal(vv);
        this.emitStoreOp(fn.valTy[vv]);
        return;
      }
      case MIR_OP_FIELD_ADDR: {
        this.emitLoadVal(fn.argPool[ast]);
        if (ex != 0) {
          this.ptrConst(ex);
          this.ptrAdd();
        }
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_INDEX_ADDR: {
        let idxVal = fn.argPool[ast + 1];
        this.emitLoadVal(fn.argPool[ast]);
        this.emitLoadVal(idxVal);
        this.ptrConstFromI32Val(idxVal);
        if (ex > 1) {
          this.ptrConst(ex);
          this.ptrMul();
        }
        this.ptrAdd();
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_GLOBAL_LOAD: {
        if (isSharedLinearGlobal(this.mod, this.structToGcTypeIdx, this.sharedMem, ex)) {
          unsafe {
            let wtCode = mirWasmValTypeCode(this.mod, this.structToGcTypeIdx, this.mod.globalTy[ex]);
            this.i32Const(this.sharedGlobalsBase + ex * 8);
            if (wtCode == WT_I64) { b.writeByte(0x29); b.writeByte(0x03); b.writeByte(0x00); }
            else if (wtCode == WT_F32) { b.writeByte(0x2a); b.writeByte(0x02); b.writeByte(0x00); }
            else if (wtCode == WT_F64) { b.writeByte(0x2b); b.writeByte(0x03); b.writeByte(0x00); }
            else { b.writeByte(0x28); b.writeByte(0x02); b.writeByte(0x00); }
          }
        } else {
          this.globalGet(ex);
        }
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_GLOBAL_STORE: {
        if (isSharedLinearGlobal(this.mod, this.structToGcTypeIdx, this.sharedMem, ex)) {
          unsafe {
            let wtCode = mirWasmValTypeCode(this.mod, this.structToGcTypeIdx, this.mod.globalTy[ex]);
            this.i32Const(this.sharedGlobalsBase + ex * 8);
            this.emitLoadVal(fn.argPool[ast]);
            if (wtCode == WT_I64) { b.writeByte(0x37); b.writeByte(0x03); b.writeByte(0x00); }
            else if (wtCode == WT_F32) { b.writeByte(0x38); b.writeByte(0x02); b.writeByte(0x00); }
            else if (wtCode == WT_F64) { b.writeByte(0x39); b.writeByte(0x03); b.writeByte(0x00); }
            else { b.writeByte(0x36); b.writeByte(0x02); b.writeByte(0x00); }
          }
        } else {
          this.emitLoadVal(fn.argPool[ast]);
          this.globalSet(ex);
        }
        return;
      }
      case MIR_OP_MEM_COPY: {
        this.emitLoadVal(fn.argPool[ast]);
        this.ptrConstFromI32Val(fn.argPool[ast]);
        this.emitLoadVal(fn.argPool[ast + 1]);
        this.ptrConstFromI32Val(fn.argPool[ast + 1]);
        this.emitLoadVal(fn.argPool[ast + 2]);
        this.ptrConstFromI32Val(fn.argPool[ast + 2]);
        b.writeByte(0xfc); emitU32(b, 10); b.writeByte(0x00); b.writeByte(0x00);
        return;
      }
      case MIR_OP_MEM_FILL: {
        this.emitLoadVal(fn.argPool[ast]);
        this.ptrConstFromI32Val(fn.argPool[ast]);
        this.emitLoadVal(fn.argPool[ast + 1]);
        this.emitLoadVal(fn.argPool[ast + 2]);
        this.ptrConstFromI32Val(fn.argPool[ast + 2]);
        b.writeByte(0xfc); emitU32(b, 11); b.writeByte(0x00);
        return;
      }
      case MIR_OP_MEM_ZEROIZE: {
        this.emitLoadVal(fn.argPool[ast]);
        this.ptrConstFromI32Val(fn.argPool[ast]);
        this.i32Const(0);
        this.emitLoadVal(fn.argPool[ast + 1]);
        this.ptrConstFromI32Val(fn.argPool[ast + 1]);
        b.writeByte(0xfc); emitU32(b, 11); b.writeByte(0x00);
        return;
      }
      case MIR_OP_MEM_GROW: {
        let gArg = fn.argPool[ast];
        this.emitLoadVal(gArg);
        this.ptrConstFromI32Val(gArg);
        b.writeByte(0x40); b.writeByte(0x00);
        if (isFlat64() && !mirIsI64(mod, fn.valTy[dst])) {
          b.writeByte(0xa7); // i32.wrap_i64
        }
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_CALL: {
        if (ex >= 0 && ex < mod.fnCount) {
          let cf = mod.getFunc(ex);
          if (cf.linkage == LINK_IMPORT && (cf.fnFlags & FN_FLAG_VARIADIC) != 0) {
            if (ty != TY_MIR_VOID && mod.tyKind[ty] != MIR_TY_VOID) {
              this.emitZero(ty);
              this.emitStoreVal(dst);
            }
            return;
          }
        }
        for (let k = 0; k < ac; k += 1) {
          this.emitLoadVal(fn.argPool[ast + k]);
        }
        let targetWasm = this.fnMap[ex] if (ex >= 0 && ex < mod.fnCount) else ex;
        b.writeByte(0x10); emitU32(b, targetWasm);
        if (ty != TY_MIR_VOID && mod.tyKind[ty] != MIR_TY_VOID) {
          this.emitStoreVal(dst);
        }
        return;
      }
      case MIR_OP_CALL_INDIRECT: {
        for (let k = 1; k < ac; k += 1) {
          this.emitLoadVal(fn.argPool[ast + k]);
        }
        let tblVal = fn.argPool[ast];
        this.emitLoadVal(tblVal); // table index
        if (mirIsI64(mod, fn.valTy[tblVal])) b.writeByte(0xa7); // i32.wrap_i64 for table32
        b.writeByte(0x11); emitU32(b, ex); b.writeByte(0x00);
        if (ty != TY_MIR_VOID && mod.tyKind[ty] != MIR_TY_VOID) {
          this.emitStoreVal(dst);
        }
        return;
      }
      case MIR_OP_ATOMIC_LOAD: {
        this.emitLoadVal(fn.argPool[ast]);
        this.emitMirAtomicOp(0x10, ty, true);
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_ATOMIC_STORE: {
        this.emitLoadVal(fn.argPool[ast]);
        let vv = fn.argPool[ast + 1];
        this.emitLoadVal(vv);
        this.emitMirAtomicOp(0x17, fn.valTy[vv], false);
        return;
      }
      case MIR_OP_ATOMIC_CAS: {
        this.emitLoadVal(fn.argPool[ast]);
        this.emitLoadVal(fn.argPool[ast + 1]);
        this.emitLoadVal(fn.argPool[ast + 2]);
        this.emitMirAtomicOp(0x48, ty, true);
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_ATOMIC_RMW: {
        let sub = 0x1e; // add
        if (ex == BUILTIN_ATOMIC_SUB) sub = 0x25;
        else if (ex == BUILTIN_ATOMIC_AND) sub = 0x2c;
        else if (ex == BUILTIN_ATOMIC_OR) sub = 0x33;
        else if (ex == BUILTIN_ATOMIC_XOR) sub = 0x3a;
        else if (ex == BUILTIN_ATOMIC_XCHG) sub = 0x41;
        else if (ex == BUILTIN_ATOMIC_MIN || ex == BUILTIN_ATOMIC_MAX) {
          this.emitAtomicMinMax(fn.argPool[ast], fn.argPool[ast + 1], ty, ex == BUILTIN_ATOMIC_MAX);
          this.emitStoreVal(dst);
          return;
        }
        this.emitLoadVal(fn.argPool[ast]);
        this.emitLoadVal(fn.argPool[ast + 1]);
        this.emitMirAtomicOp(sub, ty, true);
        this.emitStoreVal(dst);
        return;
      }
      case MIR_OP_FENCE: {
        b.writeByte(0xfe); b.writeByte(0x03); b.writeByte(0x00);
        return;
      }
      case MIR_OP_BARRIER: {
        return;
      }
      case MIR_OP_SUBGROUP_OP: {
        if (dst >= 0 && ty != TY_MIR_VOID) {
          if (ex == SG_BALLOT) {
            if (ac >= 1) this.emitLoadVal(fn.argPool[ast]);
            else this.i32Const(0);
            this.i32Const(0);
            b.writeByte(0x47); // i32.ne -> 0 or 1
          } else {
            if (ac >= 1) this.emitLoadVal(fn.argPool[ast]);
            else this.emitZero(ty);
          }
          this.emitStoreVal(dst);
        }
        return;
      }
      case MIR_OP_VEC_OP: {
        this.emitVecOp(ex, ty, dst, ast, ac, imm);
        return;
      }
      case MIR_OP_BUILTIN: {
        this.emitBuiltin(ex, ty, dst, ast, ac);
        return;
      }
      default: {
        if (dst >= 0 && ty != TY_MIR_VOID) {
          this.emitZero(ty);
          this.emitStoreVal(dst);
        }
        return;
      }
    } }
  }

  private emitZeroV128(): void {
    this.b.writeByte(0xfd);
    emitU32(this.b, 12);
    for (let z = 0; z < 16; z += 1) this.b.writeByte(0);
  }

  private emitLoadVecHi(v: i32): void {
    unsafe { if (v >= 0 && v < this.fn.valCount && this.valLocalHi[v] >= 0) {
      this.localGet(this.valLocalHi[v]);
    } else {
      this.emitZeroV128();
    } }
  }

  private emitStoreVecHi(v: i32): void {
    unsafe { if (v >= 0 && v < this.fn.valCount && this.valLocalHi[v] >= 0) {
      this.localSet(this.valLocalHi[v]);
    } else {
      this.drop();
    } }
  }

  // Maps a 128-bit or 256-bit vector type to its 128-bit lane-equivalent type.
  private halfVecTy(ty: i32): i32 {
    if (ty == TY_MIR_F32X8) return TY_MIR_F32X4;
    if (ty == TY_MIR_F64X4) return TY_MIR_F64X2;
    if (ty == TY_MIR_I32X8) return TY_MIR_I32X4;
    if (ty == TY_MIR_I64X4) return TY_MIR_I64X2;
    return ty;
  }

  // Emits a 128-bit binary vec op on the top two v128 stack values.
  private emitVecBin128(hTy: i32, sub: i32): void {
    let b = this.b;
    if (sub == VEC_AND) { b.writeByte(0xfd); emitU32(b, 78); return; }
    if (sub == VEC_OR) { b.writeByte(0xfd); emitU32(b, 80); return; }
    if (sub == VEC_XOR) { b.writeByte(0xfd); emitU32(b, 81); return; }
    if (sub == VEC_MUL && hTy == TY_MIR_I8X16) {
      // Exact 8-bit wrapping lane multiply (WASM SIMD128 has no i8x16.mul).
      this.localSet(this.scrV128_2); // b
      this.localSet(this.scrV128);   // a
      this.emitZeroV128();
      this.localSet(this.scrV128_3); // res
      for (let l = 0; l < 16; l += 1) {
        this.localGet(this.scrV128_3);
        this.localGet(this.scrV128);
        b.writeByte(0xfd); emitU32(b, 21); b.writeByte(l); // i8x16.extract_lane_s
        this.localGet(this.scrV128_2);
        b.writeByte(0xfd); emitU32(b, 21); b.writeByte(l);
        b.writeByte(0x6c); // i32.mul
        b.writeByte(0xfd); emitU32(b, 23); b.writeByte(l); // i8x16.replace_lane
        this.localSet(this.scrV128_3);
      }
      this.localGet(this.scrV128_3);
      return;
    }
    if ((sub == VEC_MIN || sub == VEC_MAX) && hTy == TY_MIR_I64X2) {
      // WASM SIMD128 has no i64x2.min/max_s: use lt_s/gt_s + v128.bitselect!
      this.localSet(this.scrV128_2); // b
      this.localSet(this.scrV128);   // a
      this.localGet(this.scrV128);
      this.localGet(this.scrV128_2);
      this.localGet(this.scrV128);
      this.localGet(this.scrV128_2);
      b.writeByte(0xfd); emitU32(b, 217 if sub == VEC_MAX else 216); // gt_s / lt_s
      b.writeByte(0xfd); emitU32(b, 82); // v128.bitselect
      return;
    }
    let vop = 0;
    if (hTy == TY_MIR_F32X4) {
      if (sub == VEC_ADD) vop = 228;
      else if (sub == VEC_SUB) vop = 229;
      else if (sub == VEC_MUL) vop = 230;
      else if (sub == VEC_DIV) vop = 231;
      else if (sub == VEC_MIN) vop = 232;
      else vop = 233;
    } else if (hTy == TY_MIR_F64X2) {
      if (sub == VEC_ADD) vop = 240;
      else if (sub == VEC_SUB) vop = 241;
      else if (sub == VEC_MUL) vop = 242;
      else if (sub == VEC_DIV) vop = 243;
      else if (sub == VEC_MIN) vop = 244;
      else vop = 245;
    } else if (hTy == TY_MIR_I8X16) {
      if (sub == VEC_ADD) vop = 110;
      else if (sub == VEC_SUB) vop = 113;
      else if (sub == VEC_MIN) vop = 118;
      else vop = 120;
    } else if (hTy == TY_MIR_I16X8) {
      if (sub == VEC_ADD) vop = 142;
      else if (sub == VEC_SUB) vop = 145;
      else if (sub == VEC_MUL) vop = 149;
      else if (sub == VEC_MIN) vop = 150;
      else vop = 152;
    } else if (hTy == TY_MIR_I64X2) {
      if (sub == VEC_ADD) vop = 206;
      else if (sub == VEC_SUB) vop = 209;
      else vop = 213; // i64x2.mul
    } else if (hTy == TY_MIR_U32X4) {
      if (sub == VEC_ADD) vop = 174;
      else if (sub == VEC_SUB) vop = 177;
      else if (sub == VEC_MUL) vop = 181;
      else if (sub == VEC_MIN) vop = 183;
      else vop = 185;
    } else {
      if (sub == VEC_ADD) vop = 174;
      else if (sub == VEC_SUB) vop = 177;
      else if (sub == VEC_MUL) vop = 181;
      else if (sub == VEC_MIN) vop = 182;
      else vop = 184;
    }
    b.writeByte(0xfd); emitU32(b, vop);
  }

  private emitVecCmp128(hTy: i32, sub: i32): void {
    let b = this.b;
    let cop = 0;
    if (hTy == TY_MIR_F32X4) {
      if (sub == VEC_CMP_EQ) cop = 65;
      else if (sub == VEC_CMP_NE) cop = 66;
      else if (sub == VEC_CMP_LT) cop = 67;
      else if (sub == VEC_CMP_GT) cop = 68;
      else if (sub == VEC_CMP_LE) cop = 69;
      else cop = 70;
    } else if (hTy == TY_MIR_F64X2) {
      if (sub == VEC_CMP_EQ) cop = 71;
      else if (sub == VEC_CMP_NE) cop = 72;
      else if (sub == VEC_CMP_LT) cop = 73;
      else if (sub == VEC_CMP_GT) cop = 74;
      else if (sub == VEC_CMP_LE) cop = 75;
      else cop = 76;
    } else if (hTy == TY_MIR_I8X16) {
      if (sub == VEC_CMP_EQ) cop = 35;
      else if (sub == VEC_CMP_NE) cop = 36;
      else if (sub == VEC_CMP_LT) cop = 37;
      else if (sub == VEC_CMP_GT) cop = 39;
      else if (sub == VEC_CMP_LE) cop = 41;
      else cop = 43;
    } else if (hTy == TY_MIR_I16X8) {
      if (sub == VEC_CMP_EQ) cop = 45;
      else if (sub == VEC_CMP_NE) cop = 46;
      else if (sub == VEC_CMP_LT) cop = 47;
      else if (sub == VEC_CMP_GT) cop = 49;
      else if (sub == VEC_CMP_LE) cop = 51;
      else cop = 53;
    } else if (hTy == TY_MIR_I64X2) {
      if (sub == VEC_CMP_EQ) cop = 214;
      else if (sub == VEC_CMP_NE) cop = 215;
      else if (sub == VEC_CMP_LT) cop = 216;
      else if (sub == VEC_CMP_GT) cop = 217;
      else if (sub == VEC_CMP_LE) cop = 218;
      else cop = 219;
    } else if (hTy == TY_MIR_U32X4) {
      if (sub == VEC_CMP_EQ) cop = 55;
      else if (sub == VEC_CMP_NE) cop = 56;
      else if (sub == VEC_CMP_LT) cop = 58;
      else if (sub == VEC_CMP_GT) cop = 60;
      else if (sub == VEC_CMP_LE) cop = 62;
      else cop = 64;
    } else {
      if (sub == VEC_CMP_EQ) cop = 55;
      else if (sub == VEC_CMP_NE) cop = 56;
      else if (sub == VEC_CMP_LT) cop = 57;
      else if (sub == VEC_CMP_GT) cop = 59;
      else if (sub == VEC_CMP_LE) cop = 61;
      else cop = 63;
    }
    b.writeByte(0xfd); emitU32(b, cop);
  }

  private emitVecHRedFromScr128(hTy: i32, redOp: i32): void {
    let b = this.b;
    // Expects input v128 already in this.scrV128; leaves scalar on stack.
    let binSub = VEC_ADD if redOp == VEC_HADD else (VEC_MIN if redOp == VEC_HMIN else VEC_MAX);
    // Step 1: swap 64-bit halves and combine
    this.localGet(this.scrV128);
    this.localGet(this.scrV128);
    this.localGet(this.scrV128);
    b.writeByte(0xfd); emitU32(b, 13);
    b.writeByte(8); b.writeByte(9); b.writeByte(10); b.writeByte(11);
    b.writeByte(12); b.writeByte(13); b.writeByte(14); b.writeByte(15);
    b.writeByte(0); b.writeByte(1); b.writeByte(2); b.writeByte(3);
    b.writeByte(4); b.writeByte(5); b.writeByte(6); b.writeByte(7);
    this.emitVecBin128(hTy, binSub);
    if (hTy == TY_MIR_F64X2) {
      b.writeByte(0xfd); emitU32(b, 33); b.writeByte(0);
      return;
    }
    if (hTy == TY_MIR_I64X2) {
      b.writeByte(0xfd); emitU32(b, 29); b.writeByte(0);
      return;
    }
    this.localSet(this.scrV128);
    // Step 2: swap 32-bit pairs and combine
    this.localGet(this.scrV128);
    this.localGet(this.scrV128);
    this.localGet(this.scrV128);
    b.writeByte(0xfd); emitU32(b, 13);
    b.writeByte(4); b.writeByte(5); b.writeByte(6); b.writeByte(7);
    b.writeByte(0); b.writeByte(1); b.writeByte(2); b.writeByte(3);
    b.writeByte(12); b.writeByte(13); b.writeByte(14); b.writeByte(15);
    b.writeByte(8); b.writeByte(9); b.writeByte(10); b.writeByte(11);
    this.emitVecBin128(hTy, binSub);
    if (hTy == TY_MIR_F32X4) {
      b.writeByte(0xfd); emitU32(b, 31); b.writeByte(0);
      return;
    }
    if (hTy == TY_MIR_I32X4 || hTy == TY_MIR_U32X4) {
      b.writeByte(0xfd); emitU32(b, 27); b.writeByte(0);
      return;
    }
    this.localSet(this.scrV128);
    // Step 3: swap 16-bit pairs and combine
    this.localGet(this.scrV128);
    this.localGet(this.scrV128);
    this.localGet(this.scrV128);
    b.writeByte(0xfd); emitU32(b, 13);
    b.writeByte(2); b.writeByte(3); b.writeByte(0); b.writeByte(1);
    b.writeByte(6); b.writeByte(7); b.writeByte(4); b.writeByte(5);
    b.writeByte(10); b.writeByte(11); b.writeByte(8); b.writeByte(9);
    b.writeByte(14); b.writeByte(15); b.writeByte(12); b.writeByte(13);
    this.emitVecBin128(hTy, binSub);
    if (hTy == TY_MIR_I16X8) {
      b.writeByte(0xfd); emitU32(b, 24); b.writeByte(0); // i16x8.extract_lane_s
      return;
    }
    this.localSet(this.scrV128);
    // Step 4 (i8x16): swap adjacent bytes and combine
    this.localGet(this.scrV128);
    this.localGet(this.scrV128);
    this.localGet(this.scrV128);
    b.writeByte(0xfd); emitU32(b, 13);
    b.writeByte(1); b.writeByte(0); b.writeByte(3); b.writeByte(2);
    b.writeByte(5); b.writeByte(4); b.writeByte(7); b.writeByte(6);
    b.writeByte(9); b.writeByte(8); b.writeByte(11); b.writeByte(10);
    b.writeByte(13); b.writeByte(12); b.writeByte(15); b.writeByte(14);
    this.emitVecBin128(hTy, binSub);
    b.writeByte(0xfd); emitU32(b, 21); b.writeByte(0); // i8x16.extract_lane_s
  }

  private emitVecOp(sub: i32, ty: i32, dst: i32, ast: i32, ac: i32, imm: i64): void {
    let fn = this.fn;
    let b = this.b;
    let mod = this.mod;
    let is256 = mirIsVec256(mod, ty);
    let hTy = this.halfVecTy(ty);

    if ((sub == VEC_LOAD_128 || sub == VEC_LOAD_256) && ac >= 1) {
      unsafe { let ptrV = fn.argPool[ast];
      this.emitLoadVal(ptrV);
      b.writeByte(0xfd); emitU32(b, 0); emitU32(b, 2); emitU32(b, 0);
      this.emitStoreVal(dst);
      if (is256 || sub == VEC_LOAD_256) {
        this.emitLoadVal(ptrV);
        b.writeByte(0xfd); emitU32(b, 0); emitU32(b, 2); emitU32(b, 16);
        this.emitStoreVecHi(dst);
      } }
      return;
    }
    if ((sub == VEC_STORE_128 || sub == VEC_STORE_256) && ac >= 2) {
      unsafe { let ptrV = fn.argPool[ast];
      let valV = fn.argPool[ast + 1];
      this.emitLoadVal(ptrV);
      this.emitLoadVal(valV);
      b.writeByte(0xfd); emitU32(b, 11); emitU32(b, 2); emitU32(b, 0);
      if (sub == VEC_STORE_256 || mirIsVec256(mod, fn.valTy[valV])) {
        this.emitLoadVal(ptrV);
        this.emitLoadVecHi(valV);
        b.writeByte(0xfd); emitU32(b, 11); emitU32(b, 2); emitU32(b, 16);
      } }
      return;
    }
    if (sub == VEC_SPLAT && ac >= 1) {
      unsafe { let srcV = fn.argPool[ast];
      let spOp = 17;
      if (hTy == TY_MIR_F32X4) spOp = 19;
      else if (hTy == TY_MIR_F64X2) spOp = 20;
      else if (hTy == TY_MIR_I64X2) spOp = 18;
      else if (hTy == TY_MIR_I16X8) spOp = 16;
      else if (hTy == TY_MIR_I8X16) spOp = 15;
      this.emitLoadVal(srcV);
      b.writeByte(0xfd); emitU32(b, spOp); }
      if (is256) {
        this.localTee(this.scrV128);
        this.emitStoreVal(dst);
        this.localGet(this.scrV128);
        this.emitStoreVecHi(dst);
      } else {
        this.emitStoreVal(dst);
      }
      return;
    }
    if (
      (sub == VEC_ADD || sub == VEC_SUB || sub == VEC_MUL || sub == VEC_DIV ||
       sub == VEC_MIN || sub == VEC_MAX || sub == VEC_AND || sub == VEC_OR || sub == VEC_XOR) &&
      ac >= 2
    ) {
      unsafe { let aV = fn.argPool[ast];
      let bV = fn.argPool[ast + 1];
      this.emitLoadVal(aV);
      this.emitLoadVal(bV);
      this.emitVecBin128(hTy, sub);
      this.emitStoreVal(dst);
      if (is256) {
        this.emitLoadVecHi(aV);
        this.emitLoadVecHi(bV);
        this.emitVecBin128(hTy, sub);
        this.emitStoreVecHi(dst);
      } }
      return;
    }
    if (sub == VEC_FMA && ac >= 3) {
      unsafe { let aV = fn.argPool[ast];
      let bV = fn.argPool[ast + 1];
      let cV = fn.argPool[ast + 2];
      if (gWasmRelaxedSimd && (hTy == TY_MIR_F32X4 || hTy == TY_MIR_F64X2)) {
        // WebAssembly Relaxed SIMD: f32x4.relaxed_madd (0xfd 0x105), f64x2.relaxed_madd (0xfd 0x107).
        let rmaddOp = 0x105 if hTy == TY_MIR_F32X4 else 0x107;
        this.emitLoadVal(aV);
        this.emitLoadVal(bV);
        this.emitLoadVal(cV);
        b.writeByte(0xfd); emitU32(b, rmaddOp);
        this.emitStoreVal(dst);
        if (is256) {
          this.emitLoadVecHi(aV);
          this.emitLoadVecHi(bV);
          this.emitLoadVecHi(cV);
          b.writeByte(0xfd); emitU32(b, rmaddOp);
          this.emitStoreVecHi(dst);
        }
        return;
      }
      let mulOp = 230 if hTy == TY_MIR_F32X4 else 242;
      let addOp = 228 if hTy == TY_MIR_F32X4 else 240;
      this.emitLoadVal(aV);
      this.emitLoadVal(bV);
      b.writeByte(0xfd); emitU32(b, mulOp);
      this.emitLoadVal(cV);
      b.writeByte(0xfd); emitU32(b, addOp);
      this.emitStoreVal(dst);
      if (is256) {
        this.emitLoadVecHi(aV);
        this.emitLoadVecHi(bV);
        b.writeByte(0xfd); emitU32(b, mulOp);
        this.emitLoadVecHi(cV);
        b.writeByte(0xfd); emitU32(b, addOp);
        this.emitStoreVecHi(dst);
      } }
      return;
    }
    if (sub >= VEC_CMP_LT && sub <= VEC_CMP_NE && ac >= 2) {
      unsafe { let aV = fn.argPool[ast];
      let bV = fn.argPool[ast + 1];
      let srcTy = fn.valTy[aV];
      let cmp256 = mirIsVec256(mod, srcTy) || is256;
      let chTy = this.halfVecTy(srcTy);
      this.emitLoadVal(aV);
      this.emitLoadVal(bV);
      this.emitVecCmp128(chTy, sub);
      this.emitStoreVal(dst);
      if (cmp256) {
        this.emitLoadVecHi(aV);
        this.emitLoadVecHi(bV);
        this.emitVecCmp128(chTy, sub);
        this.emitStoreVecHi(dst);
      } }
      return;
    }
    if (sub == VEC_SELECT && ac >= 3) {
      unsafe { let mV = fn.argPool[ast];
      let tV = fn.argPool[ast + 1];
      let fV = fn.argPool[ast + 2];
      // WASM v128.bitselect stack order: [trueVal, falseVal, mask]
      this.emitLoadVal(tV);
      this.emitLoadVal(fV);
      this.emitLoadVal(mV);
      b.writeByte(0xfd); emitU32(b, 82);
      this.emitStoreVal(dst);
      if (is256) {
        this.emitLoadVecHi(tV);
        this.emitLoadVecHi(fV);
        this.emitLoadVecHi(mV);
        b.writeByte(0xfd); emitU32(b, 82);
        this.emitStoreVecHi(dst);
      } }
      return;
    }
    if ((sub == VEC_HADD || sub == VEC_HMIN || sub == VEC_HMAX) && ac >= 1) {
      unsafe { let srcV = fn.argPool[ast];
      let vTy = fn.valTy[srcV];
      let vhTy = this.halfVecTy(vTy);
      let binSub = VEC_ADD if sub == VEC_HADD else (VEC_MIN if sub == VEC_HMIN else VEC_MAX);
      this.emitLoadVal(srcV);
      if (mirIsVec256(mod, vTy)) {
        this.emitLoadVecHi(srcV);
        this.emitVecBin128(vhTy, binSub);
      }
      this.localSet(this.scrV128);
      this.emitVecHRedFromScr128(vhTy, sub); }
      this.emitStoreVal(dst);
      return;
    }
    if (sub == VEC_EXTRACT && ac >= 1) {
      unsafe { let srcV = fn.argPool[ast];
      let vTy = fn.valTy[srcV];
      let isSrc256 = mirIsVec256(mod, vTy);
      let vhTy = this.halfVecTy(vTy);
      let halfLanes = 16 if vhTy == TY_MIR_I8X16 else (8 if vhTy == TY_MIR_I16X8 else (2 if (vhTy == TY_MIR_F64X2 || vhTy == TY_MIR_I64X2) else 4));
      let totalLanes = halfLanes * (2 if isSrc256 else 1);
      let lane = (imm as i32) & (totalLanes - 1);
      let exOp = 27;
      if (vhTy == TY_MIR_F64X2) exOp = 33;
      else if (vhTy == TY_MIR_F32X4) exOp = 31;
      else if (vhTy == TY_MIR_I64X2) exOp = 29;
      else if (vhTy == TY_MIR_I16X8) exOp = 24;
      else if (vhTy == TY_MIR_I8X16) exOp = 21;
      if (isSrc256 && lane >= halfLanes) {
        this.emitLoadVecHi(srcV);
        lane = lane - halfLanes;
      } else {
        this.emitLoadVal(srcV);
      }
      b.writeByte(0xfd); emitU32(b, exOp); b.writeByte(lane); }
      this.emitStoreVal(dst);
      return;
    }
    if (sub == VEC_MASKED_LOAD && ac >= 2) {
      unsafe { let ptrV = fn.argPool[ast];
      let cntV = fn.argPool[ast + 1];
      let is64 = hTy == TY_MIR_F64X2 || hTy == TY_MIR_I64X2;
      let esz = 1 if hTy == TY_MIR_I8X16 else (2 if hTy == TY_MIR_I16X8 else (8 if is64 else 4));
      let halfLanes = 16 / esz;
      let repOp = 28;
      let ldOp = 0x28;
      let ldAl = 2;
      if (hTy == TY_MIR_F64X2) { repOp = 34; ldOp = 0x2b; ldAl = 3; }
      else if (hTy == TY_MIR_F32X4) { repOp = 32; ldOp = 0x2a; ldAl = 2; }
      else if (hTy == TY_MIR_I64X2) { repOp = 30; ldOp = 0x29; ldAl = 3; }
      else if (hTy == TY_MIR_I16X8) { repOp = 26; ldOp = 0x2e; ldAl = 1; }
      else if (hTy == TY_MIR_I8X16) { repOp = 23; ldOp = 0x2c; ldAl = 0; }
      let halves = 2 if is256 else 1;
      for (let h = 0; h < halves; h += 1) {
        this.emitZeroV128();
        this.localSet(this.scrV128);
        for (let l = 0; l < halfLanes; l += 1) {
          let gl = h * halfLanes + l;
          this.emitLoadVal(cntV);
          this.i32Const(gl);
          b.writeByte(0x4a); // i32.gt_s
          b.writeByte(0x04); b.writeByte(0x40);
          this.localGet(this.scrV128);
          this.emitLoadVal(ptrV);
          b.writeByte(ldOp); emitU32(b, ldAl); emitU32(b, gl * esz);
          b.writeByte(0xfd); emitU32(b, repOp); b.writeByte(l);
          this.localSet(this.scrV128);
          b.writeByte(0x0b);
        }
        this.localGet(this.scrV128);
        if (h == 0) this.emitStoreVal(dst);
        else this.emitStoreVecHi(dst);
      } }
      return;
    }
    if (sub == VEC_MASKED_STORE && ac >= 3) {
      unsafe { let ptrV = fn.argPool[ast];
      let vecV = fn.argPool[ast + 1];
      let cntV = fn.argPool[ast + 2];
      let vTy = fn.valTy[vecV];
      let isV256 = mirIsVec256(mod, vTy);
      let vhTy = this.halfVecTy(vTy);
      let is64 = vhTy == TY_MIR_F64X2 || vhTy == TY_MIR_I64X2;
      let esz = 1 if vhTy == TY_MIR_I8X16 else (2 if vhTy == TY_MIR_I16X8 else (8 if is64 else 4));
      let halfLanes = 16 / esz;
      let exOp = 27;
      let stOp = 0x36;
      let stAl = 2;
      if (vhTy == TY_MIR_F64X2) { exOp = 33; stOp = 0x39; stAl = 3; }
      else if (vhTy == TY_MIR_F32X4) { exOp = 31; stOp = 0x38; stAl = 2; }
      else if (vhTy == TY_MIR_I64X2) { exOp = 29; stOp = 0x37; stAl = 3; }
      else if (vhTy == TY_MIR_I16X8) { exOp = 24; stOp = 0x3b; stAl = 1; }
      else if (vhTy == TY_MIR_I8X16) { exOp = 21; stOp = 0x3a; stAl = 0; }
      let halves = 2 if isV256 else 1;
      for (let h = 0; h < halves; h += 1) {
        for (let l = 0; l < halfLanes; l += 1) {
          let gl = h * halfLanes + l;
          this.emitLoadVal(cntV);
          this.i32Const(gl);
          b.writeByte(0x4a); // i32.gt_s
          b.writeByte(0x04); b.writeByte(0x40);
          this.emitLoadVal(ptrV);
          if (h == 0) this.emitLoadVal(vecV);
          else this.emitLoadVecHi(vecV);
          b.writeByte(0xfd); emitU32(b, exOp); b.writeByte(l);
          b.writeByte(stOp); emitU32(b, stAl); emitU32(b, gl * esz);
          b.writeByte(0x0b);
        }
      } }
      return;
    }
    if ((sub == VEC_SEXT || sub == VEC_ZEXT) && ac >= 1) {
      unsafe { let srcV = fn.argPool[ast];
      let srcTy = fn.valTy[srcV];
      let isS = sub == VEC_SEXT;
      if (is256 && hTy == TY_MIR_I64X2 && (srcTy == TY_MIR_I32X4 || srcTy == TY_MIR_U32X4)) {
        // i32x4 -> i64x4: i64x2.extend_low_i32x4_{s,u} (167/168), extend_high_i32x4_{s,u} (169/170)
        this.emitLoadVal(srcV);
        b.writeByte(0xfd); emitU32(b, 167 if isS else 168);
        this.emitStoreVal(dst);
        this.emitLoadVal(srcV);
        b.writeByte(0xfd); emitU32(b, 169 if isS else 170);
        this.emitStoreVecHi(dst);
        return;
      }
      if (!is256 && hTy == TY_MIR_I64X2 && (srcTy == TY_MIR_I32X4 || srcTy == TY_MIR_U32X4)) {
        this.emitLoadVal(srcV);
        b.writeByte(0xfd); emitU32(b, 167 if isS else 168);
        this.emitStoreVal(dst);
        return;
      } }
    }
    if (dst >= 0 && ty != TY_MIR_VOID) {
      this.emitZero(ty);
      this.emitStoreVal(dst);
      if (is256) {
        this.emitZeroV128();
        this.emitStoreVecHi(dst);
      }
    }
  }

  private emitAtomicMinMax(ptrV: i32, valV: i32, ty: i32, isMax: bool): void {
    let b = this.b;
    let is64 = mirIsI64(this.mod, ty);
    let isSigned = mirIsSignedInt(this.mod, ty);
    let oldL = this.scrI64 if is64 else this.scrI32;
    let desL = this.scrI64_2 if is64 else this.scrI32_2;
    this.emitLoadVal(ptrV);
    b.writeByte(0xfe); b.writeByte(0x11 if is64 else 0x10);
    emitU32(b, 3 if is64 else 2); emitU32(b, 0);
    this.localSet(oldL);
    b.writeByte(0x03); b.writeByte(0x40); // loop
    this.emitLoadVal(ptrV);
    this.localGet(oldL);
    this.emitLoadVal(valV);
    this.localGet(oldL);
    this.emitLoadVal(valV);
    this.localGet(oldL);
    let cop = 0;
    if (is64) cop = (0x55 if isMax else 0x53) if isSigned else (0x56 if isMax else 0x54);
    else cop = (0x4a if isMax else 0x48) if isSigned else (0x4b if isMax else 0x49);
    b.writeByte(cop);
    b.writeByte(0x1b); // select
    this.localTee(desL);
    b.writeByte(0xfe); b.writeByte(0x49 if is64 else 0x48);
    emitU32(b, 3 if is64 else 2); emitU32(b, 0);
    this.localTee(desL);
    this.localGet(oldL);
    b.writeByte(0x52 if is64 else 0x47); // ne
    b.writeByte(0x04); b.writeByte(0x40); // if
    this.localGet(desL);
    this.localSet(oldL);
    b.writeByte(0x0c); emitU32(b, 1); // br loop
    b.writeByte(0x0b); // end if
    b.writeByte(0x0b); // end loop
    this.localGet(oldL);
  }

  private emitBuiltin(id: i32, ty: i32, dst: i32, ast: i32, ac: i32): void {
    let fn = this.fn;
    let b = this.b;
    if (id == BUILTIN_SETJMP) {
      this.i32Const(0);
      this.emitStoreVal(dst);
      return;
    }
    if (id == BUILTIN_LONGJMP) {
      b.writeByte(0x00); // unreachable
      return;
    }
    // Scalar float math
    let mathOp = 0;
    switch (id) {
      case BUILTIN_F64_SQRT: mathOp = 0x9f; break;
      case BUILTIN_F64_FLOOR: mathOp = 0x9c; break;
      case BUILTIN_F64_CEIL: mathOp = 0x9b; break;
      case BUILTIN_F64_NEAREST: mathOp = 0x9e; break;
      case BUILTIN_F64_TRUNC: mathOp = 0x9d; break;
      case BUILTIN_F64_ABS: mathOp = 0x99; break;
      case BUILTIN_F64_MIN: mathOp = 0xa4; break;
      case BUILTIN_F64_MAX: mathOp = 0xa5; break;
      case BUILTIN_F64_COPYSIGN: mathOp = 0xa6; break;
      case BUILTIN_F32_SQRT: mathOp = 0x91; break;
      case BUILTIN_F32_FLOOR: mathOp = 0x8e; break;
      case BUILTIN_F32_CEIL: mathOp = 0x8d; break;
      case BUILTIN_F32_NEAREST: mathOp = 0x90; break;
      case BUILTIN_F32_TRUNC: mathOp = 0x8f; break;
      case BUILTIN_F32_ABS: mathOp = 0x8b; break;
      case BUILTIN_F32_MIN: mathOp = 0x96; break;
      case BUILTIN_F32_MAX: mathOp = 0x97; break;
      case BUILTIN_F32_COPYSIGN: mathOp = 0x98; break;
      default: break;
    }
    if (mathOp != 0) {
      unsafe { for (let k = 0; k < ac; k += 1) this.emitLoadVal(fn.argPool[ast + k]); }
      b.writeByte(mathOp);
      this.emitStoreVal(dst);
      return;
    }
    // Bit-manipulation & rotate builtins (native WASM opcodes)
    let bitOp = 0;
    let bitIs64 = false;
    let bitIsBin = false;
    switch (id) {
      case BUILTIN_CLZ32: bitOp = 0x67; break;
      case BUILTIN_CTZ32: bitOp = 0x68; break;
      case BUILTIN_POPCNT32: bitOp = 0x69; break;
      case BUILTIN_ROTL32: bitOp = 0x77; bitIsBin = true; break;
      case BUILTIN_ROTR32: bitOp = 0x78; bitIsBin = true; break;
      case BUILTIN_CLZ64: bitOp = 0x79; bitIs64 = true; break;
      case BUILTIN_CTZ64: bitOp = 0x7a; bitIs64 = true; break;
      case BUILTIN_POPCNT64: bitOp = 0x7b; bitIs64 = true; break;
      case BUILTIN_ROTL64: bitOp = 0x89; bitIs64 = true; bitIsBin = true; break;
      case BUILTIN_ROTR64: bitOp = 0x8a; bitIs64 = true; bitIsBin = true; break;
      default: break;
    }
    if (bitOp != 0) {
      unsafe {
        if (ac >= 1) {
          let a0 = fn.argPool[ast];
          this.emitLoadVal(a0);
          if (bitIs64 && !mirIsI64(this.mod, fn.valTy[a0])) b.writeByte(0xad); // i64.extend_i32_u
        }
        if (bitIsBin && ac >= 2) {
          let a1 = fn.argPool[ast + 1];
          this.emitLoadVal(a1);
          if (bitIs64 && !mirIsI64(this.mod, fn.valTy[a1])) b.writeByte(0xad); // i64.extend_i32_u
        }
        b.writeByte(bitOp);
        if (bitIs64 && dst >= 0 && !mirIsI64(this.mod, fn.valTy[dst])) b.writeByte(0xa7); // i32.wrap_i64
      }
      this.emitStoreVal(dst);
      return;
    }
    // 128-bit SIMD
    if (id == BUILTIN_SIMD_LOAD128) {
      unsafe { this.emitLoadVal(fn.argPool[ast]); }
      b.writeByte(0xfd); emitU32(b, 0x00); emitU32(b, 0); emitU32(b, 0);
      this.emitStoreVal(dst);
      return;
    }
    if (id == BUILTIN_SIMD_STORE128) {
      unsafe { this.emitLoadVal(fn.argPool[ast]);
      this.emitLoadVal(fn.argPool[ast + 1]); }
      b.writeByte(0xfd); emitU32(b, 0x0b); emitU32(b, 0); emitU32(b, 0);
      return;
    }
    if (id == BUILTIN_F32X4_EXTRACT || id == BUILTIN_F64X2_EXTRACT || id == BUILTIN_I32X4_EXTRACT) {
      unsafe { this.emitLoadVal(fn.argPool[ast]); }
      let lane = 0;
      if (ac >= 2) {
        unsafe { let lv = fn.argPool[ast + 1];
        let di = fn.valDefInst[lv];
        if (di >= 0 && (fn.instOp[di] as i32) == MIR_OP_CONST_INT) lane = fn.instImm64[di] as i32; }
      }
      let exOp = 0x1b;
      if (id == BUILTIN_F32X4_EXTRACT) exOp = 0x1f;
      else if (id == BUILTIN_F64X2_EXTRACT) exOp = 0x21;
      b.writeByte(0xfd); emitU32(b, exOp); b.writeByte(lane & 0x0f);
      this.emitStoreVal(dst);
      return;
    }
    let simdOp = 0;
    switch (id) {
      case BUILTIN_F32X4_SPLAT: simdOp = 0x13; break;
      case BUILTIN_F32X4_ADD: simdOp = 0xe4; break;
      case BUILTIN_F32X4_SUB: simdOp = 0xe5; break;
      case BUILTIN_F32X4_MUL: simdOp = 0xe6; break;
      case BUILTIN_F32X4_DIV: simdOp = 0xe7; break;
      case BUILTIN_F32X4_MIN: simdOp = 0xe8; break;
      case BUILTIN_F32X4_MAX: simdOp = 0xe9; break;
      case BUILTIN_F32X4_ABS: simdOp = 0xe0; break;
      case BUILTIN_F32X4_NEG: simdOp = 0xe1; break;
      case BUILTIN_F32X4_SQRT: simdOp = 0xe3; break;
      case BUILTIN_F32X4_CEIL: simdOp = 0x67; break;
      case BUILTIN_F32X4_FLOOR: simdOp = 0x68; break;
      case BUILTIN_F32X4_TRUNC: simdOp = 0x69; break;
      case BUILTIN_F32X4_NEAREST: simdOp = 0x6a; break;
      case BUILTIN_F64X2_SPLAT: simdOp = 0x14; break;
      case BUILTIN_F64X2_ADD: simdOp = 0xf0; break;
      case BUILTIN_F64X2_SUB: simdOp = 0xf1; break;
      case BUILTIN_F64X2_MUL: simdOp = 0xf2; break;
      case BUILTIN_F64X2_DIV: simdOp = 0xf3; break;
      case BUILTIN_F64X2_MIN: simdOp = 0xf4; break;
      case BUILTIN_F64X2_MAX: simdOp = 0xf5; break;
      case BUILTIN_F64X2_ABS: simdOp = 0xec; break;
      case BUILTIN_F64X2_NEG: simdOp = 0xed; break;
      case BUILTIN_F64X2_SQRT: simdOp = 0xef; break;
      case BUILTIN_F64X2_CEIL: simdOp = 0x74; break;
      case BUILTIN_F64X2_FLOOR: simdOp = 0x75; break;
      case BUILTIN_F64X2_TRUNC: simdOp = 0x7a; break;
      case BUILTIN_F64X2_NEAREST: simdOp = 0x94; break;
      case BUILTIN_I32X4_SPLAT: simdOp = 0x11; break;
      case BUILTIN_I32X4_ABS: simdOp = 0xa0; break;
      case BUILTIN_I32X4_NEG: simdOp = 0xa1; break;
      case BUILTIN_I32X4_MIN_S: simdOp = 0xb6; break;
      case BUILTIN_I32X4_MAX_S: simdOp = 0xb8; break;
      case BUILTIN_I32X4_ADD: simdOp = 0xae; break;
      case BUILTIN_I32X4_SUB: simdOp = 0xb1; break;
      case BUILTIN_I32X4_MUL: simdOp = 0xb5; break;
      case BUILTIN_I32X4_AND:
      case BUILTIN_V128_AND: simdOp = 0x4e; break;
      case BUILTIN_I32X4_OR:
      case BUILTIN_V128_OR: simdOp = 0x50; break;
      case BUILTIN_I32X4_XOR:
      case BUILTIN_V128_XOR: simdOp = 0x51; break;
      case BUILTIN_V128_NOT: simdOp = 0x4d; break;
      default: break;
    }
    if (simdOp != 0) {
      unsafe { for (let k = 0; k < ac; k += 1) this.emitLoadVal(fn.argPool[ast + k]); }
      b.writeByte(0xfd); emitU32(b, simdOp);
      this.emitStoreVal(dst);
      return;
    }
    if (id == BUILTIN_ATOMIC_WAIT && ac >= 2) {
      unsafe { this.emitLoadVal(fn.argPool[ast]);
      this.emitLoadVal(fn.argPool[ast + 1]); }
      if (ac >= 3) {
        unsafe { let tv = fn.argPool[ast + 2];
        this.emitLoadVal(tv);
        if (!mirIsI64(this.mod, fn.valTy[tv])) b.writeByte(0xac); }
      } else {
        this.i64Const(-1 as i64);
      }
      b.writeByte(0xfe); b.writeByte(0x01); emitU32(b, 2); emitU32(b, 0);
      this.emitStoreVal(dst);
      return;
    }
    if (id == BUILTIN_ATOMIC_WAIT64 && ac >= 2) {
      unsafe { this.emitLoadVal(fn.argPool[ast]);
      this.emitLoadVal(fn.argPool[ast + 1]); }
      if (ac >= 3) {
        unsafe { let tv = fn.argPool[ast + 2];
        this.emitLoadVal(tv);
        if (!mirIsI64(this.mod, fn.valTy[tv])) b.writeByte(0xac); }
      } else {
        this.i64Const(-1 as i64);
      }
      b.writeByte(0xfe); b.writeByte(0x02); emitU32(b, 3); emitU32(b, 0);
      this.emitStoreVal(dst);
      return;
    }
    if (id == BUILTIN_ATOMIC_NOTIFY && ac >= 1) {
      unsafe { this.emitLoadVal(fn.argPool[ast]);
      if (ac >= 2) this.emitLoadVal(fn.argPool[ast + 1]);
      else this.i32Const(-1); }
      b.writeByte(0xfe); b.writeByte(0x00); emitU32(b, 2); emitU32(b, 0);
      this.emitStoreVal(dst);
      return;
    }
    if (id == BUILTIN_MIR_SP_SAVE) {
      if (dst >= 0) {
        this.globalGet(this.spGlobalIdx);
        unsafe {
          if (isFlat64() && !mirIsI64(this.mod, fn.valTy[dst])) b.writeByte(0xa7);
        }
        this.emitStoreVal(dst);
      }
      return;
    }
    if (id == BUILTIN_MIR_SP_RESTORE) {
      if (ac >= 1) {
        unsafe {
          let sv = fn.argPool[ast];
          this.emitLoadVal(sv);
          this.ptrConstFromI32Val(sv);
        }
        this.globalSet(this.spGlobalIdx);
      }
      return;
    }
    if (id == BUILTIN_STACK_ALLOC) {
      // Dynamic-size aligned zero-filled stack alloc (spills to __bump if over stackLimit).
      let align = getStackAlignment();
      if (align < 8) align = 8;
      let szScr = this.scrI64 if isFlat64() else this.scrI32;
      let ptrScr = this.scrI64_2 if isFlat64() else this.scrI32_2;
      unsafe {
        if (ac >= 1) {
          this.emitLoadVal(fn.argPool[ast]);
          this.ptrConstFromI32Val(fn.argPool[ast]);
        } else {
          this.ptrConst(align);
        }
      }
      this.ptrConst(align - 1);
      this.ptrAdd();
      this.ptrConst(-align);
      this.ptrAnd();
      this.localTee(szScr);
      this.ptrConst(align);
      this.ptrLtS();
      b.writeByte(0x04); b.writeByte(0x40);
      this.ptrConst(align);
      this.localSet(szScr);
      b.writeByte(0x0b);

      this.globalGet(this.spGlobalIdx);
      this.localGet(szScr);
      this.ptrAdd();
      this.emitStackLimit();
      this.ptrLeU();
      b.writeByte(0x04); b.writeByte(0x40);
      this.globalGet(this.spGlobalIdx);
      this.localTee(ptrScr);
      this.localGet(szScr);
      this.ptrAdd();
      this.globalSet(this.spGlobalIdx);
      this.localGet(ptrScr);
      this.i32Const(0);
      this.localGet(szScr);
      b.writeByte(0xfc); emitU32(b, 11); b.writeByte(0x00); // memory.fill
      b.writeByte(0x05);
      // Spill to scratchAlloc()/alloc() (if present) or __bump (growing memory if needed)
      if (this.spillAllocFnIdx >= 0) {
        this.localGet(szScr);
        b.writeByte(0x10); emitU32(b, this.spillAllocFnIdx); // call spillAlloc(szScr)
        this.localSet(ptrScr);
      } else if (this.sharedMem && this.bumpMemAddr >= 0) {
        this.ptrConst(this.bumpMemAddr);
        this.ptrConst(0);
        this.ptrConst(this.bumpStart);
        if (isFlat64()) {
          b.writeByte(0xfe); b.writeByte(0x49); emitU32(b, 3); emitU32(b, 0); // i64.cmpxchg
          this.drop();
          this.ptrConst(this.bumpMemAddr);
          this.localGet(szScr);
          b.writeByte(0xfe); b.writeByte(0x1f); emitU32(b, 3); emitU32(b, 0); // i64.rmw.add
        } else {
          b.writeByte(0xfe); b.writeByte(0x48); emitU32(b, 2); emitU32(b, 0); // i32.cmpxchg
          this.drop();
          this.ptrConst(this.bumpMemAddr);
          this.localGet(szScr);
          b.writeByte(0xfe); b.writeByte(0x1e); emitU32(b, 2); emitU32(b, 0); // i32.rmw.add
        }
        this.localSet(ptrScr);
        this.localGet(ptrScr);
        this.localGet(szScr);
        this.ptrAdd();
        b.writeByte(0x3f); b.writeByte(0x00); // memory.size
        this.ptrConst(16);
        this.ptrShl();
        this.ptrGtU();
        b.writeByte(0x04); b.writeByte(0x40);
        this.localGet(szScr);
        this.ptrConst(65535);
        this.ptrAdd();
        this.ptrConst(16);
        this.ptrShrU();
        this.ptrConst(16);
        this.ptrAdd();
        b.writeByte(0x40); b.writeByte(0x00); // memory.grow
        this.drop();
        b.writeByte(0x0b);
      } else {
        this.globalGet(this.bumpGlobalIdx);
        this.localGet(szScr);
        this.ptrAdd();
        b.writeByte(0x3f); b.writeByte(0x00); // memory.size
        this.ptrConst(16);
        this.ptrShl();
        this.ptrGtU();
        b.writeByte(0x04); b.writeByte(0x40);
        this.localGet(szScr);
        this.ptrConst(65535);
        this.ptrAdd();
        this.ptrConst(16);
        this.ptrShrU();
        this.ptrConst(16);
        this.ptrAdd();
        b.writeByte(0x40); b.writeByte(0x00); // memory.grow
        this.drop();
        b.writeByte(0x0b);
        this.globalGet(this.bumpGlobalIdx);
        this.localTee(ptrScr);
        this.localGet(szScr);
        this.ptrAdd();
        this.globalSet(this.bumpGlobalIdx);
      }
      this.localGet(ptrScr);
      this.i32Const(0);
      this.localGet(szScr);
      b.writeByte(0xfc); emitU32(b, 11); b.writeByte(0x00); // memory.fill
      b.writeByte(0x0b);

      this.localGet(ptrScr);
      this.emitStoreVal(dst);
      return;
    }
    if (id == BUILTIN_CALL_INDIRECT1) {
      unsafe { if (ac >= 2) this.emitLoadVal(fn.argPool[ast + 1]);
      else this.i32Const(0);
      if (ac >= 1) {
        let tv = fn.argPool[ast];
        this.emitLoadVal(tv);
        if (mirIsI64(this.mod, fn.valTy[tv])) b.writeByte(0xa7);
      } else this.i32Const(0); }
      b.writeByte(0x11); emitU32(b, this.typeCall1Idx); b.writeByte(0x00);
      this.emitStoreVal(dst);
      return;
    }
    if (id == BUILTIN_CALL_INDIRECT_RANGE) {
      unsafe { if (ac >= 2) this.emitLoadVal(fn.argPool[ast + 1]);
      else this.i32Const(0);
      if (ac >= 3) this.emitLoadVal(fn.argPool[ast + 2]);
      else this.i32Const(0);
      if (ac >= 4) this.emitLoadVal(fn.argPool[ast + 3]);
      else this.i32Const(0);
      if (ac >= 1) {
        let tv = fn.argPool[ast];
        this.emitLoadVal(tv);
        if (mirIsI64(this.mod, fn.valTy[tv])) b.writeByte(0xa7);
      } else this.i32Const(0); }
      b.writeByte(0x11); emitU32(b, this.typeCallRangeIdx); b.writeByte(0x00);
      this.emitStoreVal(dst);
      return;
    }
    if (id == BUILTIN_TRAP) {
      b.writeByte(0x00);
      return;
    }
    if (
      id == BUILTIN_STATIC_ASSERT ||
      id == BUILTIN_THREAD_YIELD ||
      id == BUILTIN_IO_BARRIER ||
      id == BUILTIN_CLI ||
      id == BUILTIN_STI ||
      id == BUILTIN_HLT ||
      id == BUILTIN_WORKGROUP_STORE_F32
    ) {
      return;
    }
    if (id == BUILTIN_CT_DECLASSIFY_I32 && ac >= 1 && dst >= 0 && ty != TY_MIR_VOID) {
      unsafe { this.emitLoadVal(fn.argPool[ast]); }
      this.emitStoreVal(dst);
      return;
    }
    if (id == BUILTIN_THREAD_SPAWN) {
      if (this.spawnFnIdx >= 0) {
        unsafe { if (ac >= 1) this.emitLoadVal(fn.argPool[ast]);
        else this.i32Const(0);
        if (ac >= 3) this.emitLoadVal(fn.argPool[ast + 2]);
        else this.i32Const(0); }
        b.writeByte(0x10); emitU32(b, this.spawnFnIdx);
        this.emitStoreVal(dst);
      } else if (dst >= 0 && ty != TY_MIR_VOID) {
        this.emitZero(ty);
        this.emitStoreVal(dst);
      }
      return;
    }
    if (id == BUILTIN_THREAD_ID) {
      if (this.tidFnIdx >= 0) {
        b.writeByte(0x10); emitU32(b, this.tidFnIdx);
        this.emitStoreVal(dst);
      } else if (dst >= 0 && ty != TY_MIR_VOID) {
        this.emitZero(ty);
        this.emitStoreVal(dst);
      }
      return;
    }
    if (id == BUILTIN_THREAD_JOIN) {
      if (this.joinFnIdx >= 0) {
        unsafe { if (ac >= 1) this.emitLoadVal(fn.argPool[ast]);
        else this.i32Const(0); }
        b.writeByte(0x10); emitU32(b, this.joinFnIdx);
        this.emitStoreVal(dst);
      } else if (dst >= 0 && ty != TY_MIR_VOID) {
        this.i32Const(-1);
        this.emitStoreVal(dst);
      }
      return;
    }
    if (id == BUILTIN_WORKGROUP_STORE_F32 && ac >= 2 && this.wgMemBase > 0) {
      // __wg_f32[idx & 1023] = val
      this.i32Const(this.wgMemBase);
      unsafe { this.emitLoadVal(fn.argPool[ast]); }
      this.i32Const(1023);
      b.writeByte(0x71); // i32.and
      this.i32Const(2);
      b.writeByte(0x74); // i32.shl (*4)
      b.writeByte(0x6a); // i32.add
      unsafe { this.emitLoadVal(fn.argPool[ast + 1]); }
      b.writeByte(0x38); emitU32(b, 2); emitU32(b, 0); // f32.store align=4 offset=0
      return;
    }
    if (id == BUILTIN_WORKGROUP_LOAD_F32 && ac >= 1 && this.wgMemBase > 0) {
      if (dst >= 0 && ty != TY_MIR_VOID) {
        this.i32Const(this.wgMemBase);
        unsafe { this.emitLoadVal(fn.argPool[ast]); }
        this.i32Const(1023);
        b.writeByte(0x71); // i32.and
        this.i32Const(2);
        b.writeByte(0x74); // i32.shl (*4)
        b.writeByte(0x6a); // i32.add
        b.writeByte(0x2a); emitU32(b, 2); emitU32(b, 0); // f32.load align=4 offset=0
        this.emitStoreVal(dst);
      }
      return;
    }
    if (
      id == BUILTIN_NUM_WORKGROUPS_X ||
      id == BUILTIN_NUM_WORKGROUPS_Y ||
      id == BUILTIN_NUM_WORKGROUPS_Z ||
      id == BUILTIN_SUBGROUP_SIZE
    ) {
      if (dst >= 0 && ty != TY_MIR_VOID) {
        this.i32Const(1);
        this.emitStoreVal(dst);
      }
      return;
    }
    if (
      id == BUILTIN_THREAD_ID_X ||
      id == BUILTIN_THREAD_ID_Y ||
      id == BUILTIN_THREAD_ID_Z ||
      id == BUILTIN_LOCAL_ID_X ||
      id == BUILTIN_LOCAL_ID_Y ||
      id == BUILTIN_LOCAL_ID_Z ||
      id == BUILTIN_WORKGROUP_ID_X ||
      id == BUILTIN_WORKGROUP_ID_Y ||
      id == BUILTIN_WORKGROUP_ID_Z ||
      id == BUILTIN_SUBGROUP_ID ||
      id == BUILTIN_SUBGROUP_INVOCATION_ID ||
      id == BUILTIN_SUBGROUP_BALLOT ||
      id == BUILTIN_TARGET_MODE ||
      id == BUILTIN_INB ||
      id == BUILTIN_INW ||
      id == BUILTIN_INL ||
      id == BUILTIN_READ_CR3 ||
      id == BUILTIN_READ_CR2 ||
      id == BUILTIN_RDTSC ||
      id == BUILTIN_RDMSR ||
      id == BUILTIN_SYSCALL ||
      id == BUILTIN_WORKGROUP_LOAD_F32
    ) {
      if (dst >= 0 && ty != TY_MIR_VOID) {
        if (id == BUILTIN_SYSCALL) {
          this.i64Const(-1 as i64);
        } else {
          this.emitZero(ty);
        }
        this.emitStoreVal(dst);
      }
      return;
    }
    if (dst >= 0 && ty != TY_MIR_VOID) {
      this.emitZero(ty);
      this.emitStoreVal(dst);
    }
  }
}

function emitIndexedLocalName(buf: ByteBuffer, prefixByte: i32, idx: i32): void {
  let m = scratchMark();
  unsafe { let digits = scratchAlloc(16) as u8*;
  let v = idx;
  let dLen = 0;
  if (v == 0) {
    digits[0] = 48 as u8;
    dLen = 1;
  } else {
    while (v > 0 && dLen < 12) {
      digits[dLen] = (48 + (v % 10)) as u8;
      v = v / 10;
      dLen += 1;
    }
  }
  emitU32(buf, 1 + dLen);
  buf.writeByte(prefixByte);
  let k = dLen - 1;
  while (k >= 0) {
    buf.writeByte(digits[k] as i32);
    k -= 1;
  } }
  scratchReset(m);
}

let gWasmRelaxedSimd: bool = false;

export function setWasmRelaxedSimd(enabled: bool): void {
  gWasmRelaxedSimd = enabled;
}

export function isWasmRelaxedSimd(): bool {
  return gWasmRelaxedSimd;
}

export function getWasmRelaxedSimd(): bool {
  return gWasmRelaxedSimd;
}

// ─── Per-Function Encoded WASM Body Cache (WBC1) ─────────────────────────────
export const WASM_MIR_WBC_VERSION: i32 = 2;
export const WBC_MAGIC: i32 = 0x31434257; // "WBC1" little-endian
const WBC_VERSION: i32 = WASM_MIR_WBC_VERSION;
export const WBC_HEADER_BYTES: i32 = 24;
const WBC_ENTRY_BYTES: i32 = 32;
const WBC_FNV_OFF: u64 = 0xcbf29ce484222325 as u64;
const WBC_FNV_PRIME: u64 = 0x100000001b3 as u64;
const WBC_MIX2_OFF: u64 = 0x84222325cbf29ce4 as u64;
const WBC_MIX2_PRIME: u64 = 0x517cc1b727220a95 as u64;

let gWbcInPtr: usize = 0;
let gWbcInLen: i32 = 0;
let gWbcCompilerFp: u64 = 0 as u64;
let gWbcRecordOut: bool = false;
let gWbcForceOut: bool = false;
let gWbcOutPtr: usize = 0;
let gWbcOutLen: i32 = 0;
let gWbcMisses: i32 = 0;

export function setWasmBodyCacheConfig(
  prevPtr: usize,
  prevLen: i32,
  compilerFp: u64,
  recordOut: bool,
  forceOut: bool
): void {
  gWbcInPtr = prevPtr;
  gWbcInLen = prevLen;
  gWbcCompilerFp = compilerFp;
  gWbcRecordOut = recordOut;
  gWbcForceOut = forceOut;
  gWbcOutPtr = 0;
  gWbcOutLen = 0;
  gWbcMisses = 0;
}

export function clearWasmBodyCache(): void {
  gWbcInPtr = 0;
  gWbcInLen = 0;
  gWbcCompilerFp = 0 as u64;
  gWbcRecordOut = false;
  gWbcForceOut = false;
  gWbcOutPtr = 0;
  gWbcOutLen = 0;
  gWbcMisses = 0;
}

export function getWasmBodyCacheOutputPtr(): usize {
  return gWbcOutPtr;
}

export function getWasmBodyCacheOutputLen(): i32 {
  return gWbcOutLen;
}

export function getWasmBodyCacheMisses(): i32 {
  return gWbcMisses;
}

function wbcReadLeU32(base: usize): u32 {
  unsafe { let p = base as u8*;
  return (p[0] as u32)
    | ((p[1] as u32) << (8 as u32))
    | ((p[2] as u32) << (16 as u32))
    | ((p[3] as u32) << (24 as u32)); }
}

function wbcReadLeU64(base: usize): u64 {
  let lo = wbcReadLeU32(base) as u64;
  let hi = wbcReadLeU32(base + (4 as usize)) as u64;
  return lo | (hi << (32 as u64));
}

function wbcWriteLeU32(base: usize, v: u32): void {
  unsafe { let p = base as u8*;
  p[0] = (v & (0xff as u32)) as u8;
  p[1] = ((v >> (8 as u32)) & (0xff as u32)) as u8;
  p[2] = ((v >> (16 as u32)) & (0xff as u32)) as u8;
  p[3] = ((v >> (24 as u32)) & (0xff as u32)) as u8; }
}

function wbcWriteLeU64(base: usize, v: u64): void {
  wbcWriteLeU32(base, (v & (0xffffffff as u64)) as u32);
  wbcWriteLeU32(base + (4 as usize), ((v >> (32 as u64)) & (0xffffffff as u64)) as u32);
}

function wbcFnv32(data: usize, len: i32): u32 {
  unsafe { let raw = data as u8*;
  let h: u32 = 0x811c9dc5 as u32;
  let i = 0;
  let lim4 = len - 3;
  while (i < lim4) {
    let w = (raw[i] as u32)
      | ((raw[i + 1] as u32) << (8 as u32))
      | ((raw[i + 2] as u32) << (16 as u32))
      | ((raw[i + 3] as u32) << (24 as u32));
    h = (h ^ w) * (0x01000193 as u32);
    i += 4;
  }
  while (i < len) {
    h = (h ^ (raw[i] as u32)) * (0x01000193 as u32);
    i += 1;
  }
  return h; }
}

function wbcMix1(h: u64, v: u64): u64 {
  return (h ^ v) * WBC_FNV_PRIME;
}

function wbcMix2(h: u64, v: u64): u64 {
  let x = (h ^ v) * WBC_MIX2_PRIME;
  return x ^ (x >> (29 as u64));
}

function wbcHashI32Arr(hLo: u64*, hHi: u64*, arr: i32*, count: i32): void {
  unsafe { let lo = hLo[0];
  let hi = hHi[0];
  lo = wbcMix1(lo, (count as u32) as u64);
  hi = wbcMix2(hi, (count as u32) as u64);
  let i = 0;
  let lim2 = count - 1;
  while (i < lim2) {
    let v = ((arr[i] as u32) as u64) | (((arr[i + 1] as u32) as u64) << (32 as u64));
    lo = wbcMix1(lo, v);
    hi = wbcMix2(hi, v);
    i += 2;
  }
  if (i < count) {
    let v = (arr[i] as u32) as u64;
    lo = wbcMix1(lo, v);
    hi = wbcMix2(hi, v);
  }
  hLo[0] = lo;
  hHi[0] = hi; }
}

function wbcHashU16Arr(hLo: u64*, hHi: u64*, arr: u16*, count: i32): void {
  unsafe { let lo = hLo[0];
  let hi = hHi[0];
  lo = wbcMix1(lo, (count as u32) as u64);
  hi = wbcMix2(hi, (count as u32) as u64);
  let i = 0;
  let lim4 = count - 3;
  while (i < lim4) {
    let v = ((arr[i] as u32) as u64)
      | (((arr[i + 1] as u32) as u64) << (16 as u64))
      | (((arr[i + 2] as u32) as u64) << (32 as u64))
      | (((arr[i + 3] as u32) as u64) << (48 as u64));
    lo = wbcMix1(lo, v);
    hi = wbcMix2(hi, v);
    i += 4;
  }
  while (i < count) {
    let v = (arr[i] as u32) as u64;
    lo = wbcMix1(lo, v);
    hi = wbcMix2(hi, v);
    i += 1;
  }
  hLo[0] = lo;
  hHi[0] = hi; }
}

function wbcHashU8Arr(hLo: u64*, hHi: u64*, arr: u8*, count: i32): void {
  unsafe { let lo = hLo[0];
  let hi = hHi[0];
  lo = wbcMix1(lo, (count as u32) as u64);
  hi = wbcMix2(hi, (count as u32) as u64);
  let i = 0;
  let lim8 = count - 7;
  while (i < lim8) {
    let lo4 = ((arr[i] as u32)
      | ((arr[i + 1] as u32) << (8 as u32))
      | ((arr[i + 2] as u32) << (16 as u32))
      | ((arr[i + 3] as u32) << (24 as u32))) as u64;
    let hi4 = ((arr[i + 4] as u32)
      | ((arr[i + 5] as u32) << (8 as u32))
      | ((arr[i + 6] as u32) << (16 as u32))
      | ((arr[i + 7] as u32) << (24 as u32))) as u64;
    let v = lo4 | (hi4 << (32 as u64));
    lo = wbcMix1(lo, v);
    hi = wbcMix2(hi, v);
    i += 8;
  }
  while (i < count) {
    let v = (arr[i] as u32) as u64;
    lo = wbcMix1(lo, v);
    hi = wbcMix2(hi, v);
    i += 1;
  }
  hLo[0] = lo;
  hHi[0] = hi; }
}

function wbcHashI64Arr(hLo: u64*, hHi: u64*, arr: i64*, count: i32): void {
  unsafe { let lo = hLo[0];
  let hi = hHi[0];
  lo = wbcMix1(lo, (count as u32) as u64);
  hi = wbcMix2(hi, (count as u32) as u64);
  for (let i = 0; i < count; i += 1) {
    let v = arr[i] as u64;
    lo = wbcMix1(lo, v);
    hi = wbcMix2(hi, v);
  }
  hLo[0] = lo;
  hHi[0] = hi; }
}

function wbcHashFuncKey(
  mod: MirModule,
  f: MirFunc,
  modCtxLo: u64,
  modCtxHi: u64,
  fnMap: i32*,
  fnHasRetSlot: u8*,
  isPoolInt: bool,
  slotBefore: i32,
  outLo: u64*,
  outHi: u64*
): void {
  unsafe { outLo[0] = modCtxLo;
  outHi[0] = modCtxHi;
  let isClosureBox = bytesStartsWith(f.namePtr, f.nameLen, "_lmb_" as usize, 5) ||
    bytesStartsWith(f.namePtr, f.nameLen, "_fnw_" as usize, 5);
  let lo = outLo[0];
  let hi = outHi[0];
  let flags = (1 if isPoolInt else 0) | ((2 if isClosureBox else 0));
  lo = wbcMix1(lo, (flags as u32) as u64);
  hi = wbcMix2(hi, (flags as u32) as u64);
  lo = wbcMix1(lo, (slotBefore as u32) as u64);
  hi = wbcMix2(hi, (slotBefore as u32) as u64);
  lo = wbcMix1(lo, (f.paramCount as u32) as u64);
  hi = wbcMix2(hi, (f.paramCount as u32) as u64);
  lo = wbcMix1(lo, (f.paramValStart as u32) as u64);
  hi = wbcMix2(hi, (f.paramValStart as u32) as u64);
  lo = wbcMix1(lo, (f.retTy as u32) as u64);
  hi = wbcMix2(hi, (f.retTy as u32) as u64);
  lo = wbcMix1(lo, (f.blkCount as u32) as u64);
  hi = wbcMix2(hi, (f.blkCount as u32) as u64);
  lo = wbcMix1(lo, (f.instCount as u32) as u64);
  hi = wbcMix2(hi, (f.instCount as u32) as u64);
  lo = wbcMix1(lo, (f.valCount as u32) as u64);
  hi = wbcMix2(hi, (f.valCount as u32) as u64);
  lo = wbcMix1(lo, (f.argCount as u32) as u64);
  hi = wbcMix2(hi, (f.argCount as u32) as u64);
  lo = wbcMix1(lo, (f.switchCount as u32) as u64);
  hi = wbcMix2(hi, (f.switchCount as u32) as u64);
  outLo[0] = lo;
  outHi[0] = hi;

  let vc = f.valCount;
  if (vc > 0) {
    wbcHashI32Arr(outLo, outHi, f.valTy, vc);
    wbcHashI32Arr(outLo, outHi, f.valDefInst, vc);
    wbcHashU8Arr(outLo, outHi, f.valIsParam, vc);
  }
  let bc = f.blkCount;
  if (bc > 0) {
    wbcHashI32Arr(outLo, outHi, f.blkFirstInst, bc);
    wbcHashI32Arr(outLo, outHi, f.blkParamStart, bc);
    wbcHashI32Arr(outLo, outHi, f.blkParamCount, bc);
    wbcHashI32Arr(outLo, outHi, f.blkTermOp, bc);
    wbcHashI32Arr(outLo, outHi, f.blkCondVal, bc);
    wbcHashI32Arr(outLo, outHi, f.blkRetVal, bc);
    wbcHashI32Arr(outLo, outHi, f.blkSucc0, bc);
    wbcHashI32Arr(outLo, outHi, f.blkSucc1, bc);
    wbcHashI32Arr(outLo, outHi, f.blkArg0Start, bc);
    wbcHashI32Arr(outLo, outHi, f.blkArg0Count, bc);
    wbcHashI32Arr(outLo, outHi, f.blkArg1Start, bc);
    wbcHashI32Arr(outLo, outHi, f.blkArg1Count, bc);
    wbcHashI32Arr(outLo, outHi, f.blkSwitchStart, bc);
    wbcHashI32Arr(outLo, outHi, f.blkSwitchCount, bc);
  }
  let ic = f.instCount;
  if (ic > 0) {
    wbcHashU16Arr(outLo, outHi, f.instOp, ic);
    wbcHashU16Arr(outLo, outHi, f.instFlags, ic);
    wbcHashI32Arr(outLo, outHi, f.instTy, ic);
    wbcHashI32Arr(outLo, outHi, f.instDstVal, ic);
    wbcHashI32Arr(outLo, outHi, f.instArgStart, ic);
    wbcHashU16Arr(outLo, outHi, f.instArgCount, ic);
    wbcHashI32Arr(outLo, outHi, f.instExtra, ic);
    wbcHashI64Arr(outLo, outHi, f.instImm64, ic);
    wbcHashI32Arr(outLo, outHi, f.instNext, ic);
  }
  if (f.argCount > 0) {
    wbcHashI32Arr(outLo, outHi, f.argPool, f.argCount);
  }
  if (f.switchCount > 0) {
    wbcHashI64Arr(outLo, outHi, f.switchVals, f.switchCount);
    wbcHashI32Arr(outLo, outHi, f.switchTargets, f.switchCount);
  }
  // Mix exact resolved callee WASM indices / ret-slot / retTy for CALL and FN_ADDR.
  lo = outLo[0];
  hi = outHi[0];
  for (let ii = 0; ii < ic; ii += 1) {
    let op = f.instOp[ii] as i32;
    if (op == MIR_OP_CALL) {
      let callee = f.instExtra[ii];
      if (callee >= 0 && callee < mod.fnCount) {
        let cf = mod.getFunc(callee);
        let mapped = (fnMap[callee] as u32) as u64;
        let hrs = (fnHasRetSlot[callee] as u32) as u64;
        let rty = (cf.retTy as u32) as u64;
        lo = wbcMix1(lo, mapped); hi = wbcMix2(hi, mapped);
        lo = wbcMix1(lo, hrs); hi = wbcMix2(hi, hrs);
        lo = wbcMix1(lo, rty); hi = wbcMix2(hi, rty);
      }
    } else if (op == MIR_OP_FN_ADDR) {
      let origIdx = f.instImm64[ii] as i32;
      if (origIdx >= 0 && origIdx < mod.fnCount) {
        let mapped = (fnMap[origIdx] as u32) as u64;
        lo = wbcMix1(lo, mapped); hi = wbcMix2(hi, mapped);
      }
    }
  }
  outLo[0] = lo;
  outHi[0] = hi; }
}

export function emitWasmMir(mod: MirModule): ByteBuffer {
  let out = new ByteBuffer(8192);
  let m1 = scratchMarkPool(1);
  // WASM header: magic \0asm, version 1
  out.writeByte(0x00); out.writeByte(0x61); out.writeByte(0x73); out.writeByte(0x6d);
  out.writeByte(0x01); out.writeByte(0x00); out.writeByte(0x00); out.writeByte(0x00);

  let fnCount = mod.fnCount;
  // Scan whether indirect function table or shared-memory threads are needed.
  let needTable = false;
  let usesSharedThreads = false;
  for (let i = 0; i < fnCount; i += 1) {
    let f = mod.getFunc(i);
    if (f.linkage == LINK_IMPORT) continue;
    if (f.paramCount >= 1 && bytesContains(f.namePtr, f.nameLen, "__vdisp_" as usize, 8)) {
      needTable = true;
    }
    for (let bi = 0; bi < f.blkCount; bi += 1) {
      unsafe { let ii = f.blkFirstInst[bi];
      while (ii >= 0) {
        let op = f.instOp[ii] as i32;
        if (
          op == MIR_OP_FN_ADDR ||
          op == MIR_OP_CALL_INDIRECT ||
          (op == MIR_OP_BUILTIN && (f.instExtra[ii] == BUILTIN_CALL_INDIRECT1 || f.instExtra[ii] == BUILTIN_CALL_INDIRECT_RANGE))
        ) {
          needTable = true;
        }
        if (
          op == MIR_OP_BUILTIN &&
          (f.instExtra[ii] == BUILTIN_THREAD_SPAWN ||
            f.instExtra[ii] == BUILTIN_THREAD_JOIN)
        ) {
          usesSharedThreads = true;
        }
        ii = f.instNext[ii];
      } }
    }
  }
  let sharedMem = (getEmitSharedMemory() != 0) || usesSharedThreads;
  usesSharedThreads = sharedMem;
  if (usesSharedThreads) needTable = true;
  let importMem = sharedMem;
  let threadImpCount = 3 if usesSharedThreads else 0;

  unsafe { let fnMap = scratchAllocPool(1, ((fnCount + 1) as usize) * 4) as i32*;
  let impCount = 0;
  let defCount = 0;
  for (let i = 0; i < fnCount; i += 1) {
    let f = mod.getFunc(i);
    if (f.linkage == LINK_IMPORT && (f.fnFlags & FN_FLAG_VARIADIC) == 0) {
      fnMap[i] = impCount;
      impCount += 1;
    } else {
      fnMap[i] = -1;
      defCount += 1;
    }
  }
  let spawnFnIdx = impCount if usesSharedThreads else -1;
  let tidFnIdx = (impCount + 1) if usesSharedThreads else -1;
  let joinFnIdx = (impCount + 2) if usesSharedThreads else -1;
  let totalImpCount = impCount + threadImpCount;
  let totalFnCount = totalImpCount + defCount;
  let defIdx = totalImpCount;
  for (let i = 0; i < fnCount; i += 1) {
    if (fnMap[i] < 0) {
      fnMap[i] = defIdx;
      defIdx += 1;
    }
  }

  let allocFnWasmIdx = -1;
  let allocMirIdx = -1;
  let scratchAllocWasmIdx = -1;
  for (let i = 0; i < fnCount; i += 1) {
    let f = mod.getFunc(i);
    if (f.linkage != LINK_IMPORT && f.paramCount == 1) {
      if (allocFnWasmIdx < 0 && bytesEquals(f.namePtr, f.nameLen, "alloc" as usize, 5)) {
        allocFnWasmIdx = fnMap[i];
        allocMirIdx = i;
      } else if (scratchAllocWasmIdx < 0 && bytesEquals(f.namePtr, f.nameLen, "scratchAlloc" as usize, 12)) {
        scratchAllocWasmIdx = fnMap[i];
      }
    }
  }

  // Count managed structs for native WasmGC `rec` group + `0x5f` struct types.
  let gcStructCount = 0;
  let managedOrd = scratchAllocPool(1, ((mod.structCount + 1) as usize) * 4) as i32*;
  let structToGcTypeIdx = scratchAllocPool(1, ((mod.structCount + 1) as usize) * 4) as i32*;
  for (let s = 0; s < mod.structCount; s += 1) {
    structToGcTypeIdx[s] = -1;
    if (mod.structIsManaged[s] != 0u8) {
      managedOrd[s] = gcStructCount;
      gcStructCount += 1;
    } else {
      managedOrd[s] = -1;
    }
  }

  // Intern function signatures (two-pass when gcStructCount > 0 so real type indices appear in sigs).
  let sigs = new MirSigTable();
  let fnTypeIdx = scratchAllocPool(1, ((fnCount + 1) as usize) * 4) as i32*;
  let vdispSigIdx = scratchAllocPool(1, ((fnCount + 1) as usize) * 4) as i32*;
  let passMap = managedOrd if gcStructCount > 0 else structToGcTypeIdx;
  for (let i = 0; i < fnCount; i += 1) {
    let f = mod.getFunc(i);
    fnTypeIdx[i] = sigs.internFunc(mod, f, passMap);
    if (f.linkage != LINK_IMPORT && f.paramCount >= 1 && bytesContains(f.namePtr, f.nameLen, "__vdisp_" as usize, 8)) {
      vdispSigIdx[i] = sigs.internFuncSkipFirst(mod, f, passMap);
    } else {
      vdispSigIdx[i] = -1;
    }
  }
  let threadSpawnSigIdx = sigs.internI32Sig(2) if usesSharedThreads else 0;
  let threadIdSigIdx = sigs.internI32Sig(0) if usesSharedThreads else 0;
  let threadJoinSigIdx = sigs.internI32Sig(1) if usesSharedThreads else 0;
  let fnHasRetSlot = scratchAllocPool(1, (fnCount + 1) as usize) as u8*;
  for (let i = 0; i <= fnCount; i += 1) fnHasRetSlot[i] = 0 as u8;
  for (let i = 0; i < fnCount; i += 1) {
    let f = mod.getFunc(i);
    if (f.linkage == LINK_IMPORT) continue;
    if (vdispSigIdx[i] >= 0) {
      if (f.retTy != TY_MIR_VOID && mod.tyKind[f.retTy] != MIR_TY_VOID) {
        fnHasRetSlot[i] = 1 as u8;
      }
      continue;
    }
    for (let bi = 0; bi < f.blkCount; bi += 1) {
      let ii = f.blkFirstInst[bi];
      let found = false;
      while (ii >= 0) {
        if ((f.instOp[ii] as i32) == MIR_OP_STACK_SLOT && f.instImm64[ii] == (3 as i64)) {
          fnHasRetSlot[i] = 1 as u8;
          found = true;
          break;
        }
        ii = f.instNext[ii];
      }
      if (found) break;
    }
  }
  let typeCall1Idx = sigs.internCall1Sig() if needTable else 0;
  let typeCallRangeIdx = sigs.internI32Sig(3) if needTable else 0;

  if (gcStructCount > 0) {
    let sigCount = sigs.count;
    for (let s = 0; s < mod.structCount; s += 1) {
      if (managedOrd[s] >= 0) structToGcTypeIdx[s] = sigCount + managedOrd[s];
    }
    sigs = new MirSigTable();
    for (let i = 0; i < fnCount; i += 1) {
      let f = mod.getFunc(i);
      fnTypeIdx[i] = sigs.internFunc(mod, f, structToGcTypeIdx);
      if (vdispSigIdx[i] >= 0) {
        vdispSigIdx[i] = sigs.internFuncSkipFirst(mod, f, structToGcTypeIdx);
      }
    }
    if (usesSharedThreads) {
      threadSpawnSigIdx = sigs.internI32Sig(2);
      threadIdSigIdx = sigs.internI32Sig(0);
      threadJoinSigIdx = sigs.internI32Sig(1);
    }
    if (needTable) {
      typeCall1Idx = sigs.internCall1Sig();
      typeCallRangeIdx = sigs.internI32Sig(3);
    }
  }

  // 1. Type section
  if (sigs.count > 0 || gcStructCount > 0) {
    let typeSec = newScratchBufPool1(sigs.sigBuf.len + gcStructCount * 32 + 32);
    if (gcStructCount > 0) {
      emitU32(typeSec, 1);
      typeSec.writeByte(0x4e); // WasmGC rec group
      emitU32(typeSec, sigs.count + gcStructCount);
    } else {
      emitU32(typeSec, sigs.count);
    }
    if (sigs.sigBuf.len > 0) {
      typeSec.writeBytes(sigs.sigBuf.data, sigs.sigBuf.len);
    }
    if (gcStructCount > 0) {
      for (let s = 0; s < mod.structCount; s += 1) {
        if (structToGcTypeIdx[s] < 0) continue;
        typeSec.writeByte(0x5f); // WasmGC struct type
        let fs = mod.structFieldStart[s];
        let fc = mod.structFieldCount[s];
        emitU32(typeSec, fc);
        for (let fi = 0; fi < fc; fi += 1) {
          let fTy = mod.fieldTy[fs + fi];
          emitWasmValTypeCode(typeSec, mirWasmValTypeCode(mod, structToGcTypeIdx, fTy));
          typeSec.writeByte(0x01); // mutable
        }
      }
    }
    emitSection(out, 1, typeSec);
  }

  // 2. Import section
  let totalImpEntries = totalImpCount + (1 if importMem else 0);
  if (totalImpEntries > 0) {
    let impSec = newScratchBufPool1(512);
    emitU32(impSec, totalImpEntries);
    for (let i = 0; i < fnCount; i += 1) {
      let f = mod.getFunc(i);
      if (f.linkage != LINK_IMPORT || (f.fnFlags & FN_FLAG_VARIADIC) != 0) continue;
      let mPtr = f.impModPtr if f.impModLen > 0 else ("env" as usize);
      let mLen = f.impModLen if f.impModLen > 0 else 3;
      let sPtr = f.impSymPtr if f.impSymLen > 0 else f.namePtr;
      let sLen = f.impSymLen if f.impSymLen > 0 else f.nameLen;
      emitName(impSec, mPtr as u8*, mLen);
      emitName(impSec, sPtr as u8*, sLen);
      impSec.writeByte(0x00);
      emitU32(impSec, fnTypeIdx[i]);
    }
    if (usesSharedThreads) {
      emitName(impSec, "env" as u8*, 3);
      emitName(impSec, "host_thread_spawn" as u8*, 17);
      impSec.writeByte(0x00);
      emitU32(impSec, threadSpawnSigIdx);

      emitName(impSec, "env" as u8*, 3);
      emitName(impSec, "host_thread_id" as u8*, 14);
      impSec.writeByte(0x00);
      emitU32(impSec, threadIdSigIdx);

      emitName(impSec, "env" as u8*, 3);
      emitName(impSec, "host_thread_join" as u8*, 16);
      impSec.writeByte(0x00);
      emitU32(impSec, threadJoinSigIdx);
    }
    if (importMem) {
      emitName(impSec, "env" as u8*, 3);
      emitName(impSec, "memory" as u8*, 6);
      impSec.writeByte(0x02);
      impSec.writeByte(0x07 if isFlat64() else 0x03); // shared + max (+ memory64)
      emitU32(impSec, 64);
      emitU32(impSec, 4096);
    }
    emitSection(out, 2, impSec);
  }

  // 3. Function section
  if (defCount > 0) {
    let fnSec = newScratchBufPool1(256);
    emitU32(fnSec, defCount);
    for (let i = 0; i < fnCount; i += 1) {
      let f = mod.getFunc(i);
      if (f.linkage == LINK_IMPORT && (f.fnFlags & FN_FLAG_VARIADIC) == 0) continue;
      emitU32(fnSec, fnTypeIdx[i]);
    }
    emitSection(out, 3, fnSec);
  }

  // 4. Table section
  if (needTable && totalFnCount > 0) {
    let tblSec = newScratchBufPool1(32);
    emitU32(tblSec, 1);
    tblSec.writeByte(0x70); // funcref
    tblSec.writeByte(0x00); // min only
    emitU32(tblSec, totalFnCount);
    emitSection(out, 4, tblSec);
  }

  // Memory layout (reserve static data-segment slots for imm=4 vtables / static closures)
  let staticDataCursor = (mod.dataLen + 7) & ~7;
  if (staticDataCursor < 1024) staticDataCursor = 1024;
  let staticSlotStart = staticDataCursor;
  let wgMemBase = 0;
  for (let i = 0; i < fnCount; i += 1) {
    let f = mod.getFunc(i);
    if (f.linkage == LINK_IMPORT) continue;
    for (let bi = 0; bi < f.blkCount; bi += 1) {
      let ii = f.blkFirstInst[bi];
      while (ii >= 0) {
        let op = f.instOp[ii] as i32;
        if (op == MIR_OP_STACK_SLOT && f.instImm64[ii] == (4 as i64)) {
          let sz = f.instExtra[ii] if f.instExtra[ii] > 0 else 8;
          let al = (sz + 7) & ~7;
          staticDataCursor += al;
        } else if (op == MIR_OP_BUILTIN && (f.instExtra[ii] == BUILTIN_WORKGROUP_LOAD_F32 || f.instExtra[ii] == BUILTIN_WORKGROUP_STORE_F32)) {
          wgMemBase = 1;
        }
        ii = f.instNext[ii];
      }
    }
  }
  if (wgMemBase != 0) {
    staticDataCursor = (staticDataCursor + 15) & ~15;
    wgMemBase = staticDataCursor;
    staticDataCursor += 4096; // 1024 * f32 workgroup shared fallback buffer (zero-init linear memory)
  }
  let sharedGlobalsInitFlagAddr = -1;
  let sharedGlobalsBase = -1;
  let hasNonZeroSharedGlobal = false;
  if (sharedMem && mod.globalCount > 0) {
    staticDataCursor = (staticDataCursor + 15) & ~15;
    sharedGlobalsInitFlagAddr = staticDataCursor;
    staticDataCursor += 8;
    sharedGlobalsBase = staticDataCursor;
    staticDataCursor += mod.globalCount * 8;
    for (let gi = 0; gi < mod.globalCount; gi += 1) {
      if (isSharedLinearGlobal(mod, structToGcTypeIdx, sharedMem, gi)) {
        unsafe {
          let ik = mod.globalInitKind[gi] as i32;
          let ib = mod.globalInitBits[gi];
          if (ik != 0 && ib != (0 as i64)) {
            hasNonZeroSharedGlobal = true;
            break;
          }
        }
      }
    }
  }
  let staticSlotCursor = scratchAllocPool(1, 4) as i32*;
  staticSlotCursor[0] = staticSlotStart;
  let effectiveDataEnd = staticDataCursor if staticDataCursor > mod.dataLen else mod.dataLen;
  let stackBase = (effectiveDataEnd + 15) & ~15;
  if (stackBase < 65536) stackBase = 65536;
  if (sharedMem && stackBase - effectiveDataEnd < 16) stackBase += 16;
  let stackLimit = stackBase + 262144;
  let bumpStart = (stackBase + 64 * 65536) if sharedMem else stackLimit;
  let bumpMemAddr = (stackBase - 8) if sharedMem else -1;
  let minPages = (bumpStart + 65535) / 65536;
  if (minPages < 16) minPages = 16;

  // 5. Memory section (omitted when importing env.memory)
  if (!importMem) {
    let memSec = newScratchBufPool1(16);
    emitU32(memSec, 1);
    memSec.writeByte(0x04 if isFlat64() else 0x00); // memory64 min-only vs memory32 min-only
    emitU32(memSec, minPages);
    emitSection(out, 5, memSec);
  }

  // 6. Global section (module globals + __bump + __sp [+ __spLimit])
  let bumpGlobalIdx = mod.globalCount;
  let spGlobalIdx = mod.globalCount + 1;
  let spLimitGlobalIdx = (mod.globalCount + 2) if sharedMem else -1;
  let globSec = newScratchBufPool1(256);
  emitU32(globSec, mod.globalCount + (3 if sharedMem else 2));
  for (let i = 0; i < mod.globalCount; i += 1) {
    let gTy = mod.globalTy[i];
    let wtCode = mirWasmValTypeCode(mod, structToGcTypeIdx, gTy);
    let initK = mod.globalInitKind[i] as i32;
    let initB = mod.globalInitBits[i];
    emitWasmValTypeCode(globSec, wtCode);
    globSec.writeByte(0x01); // mutable
    if (wtCode < 0) {
      globSec.writeByte(0xd0); // ref.null $t
      emitI32(globSec, -(wtCode + 1));
    } else if (wtCode == WT_F64) {
      globSec.writeByte(0x44);
      globSec.writeF64(bitsToF64(initB) if initK == 2 else ((initB as f64) if initK == 1 else 0.0));
    } else if (wtCode == WT_F32) {
      globSec.writeByte(0x43);
      globSec.writeF32(bitsToF64(initB) if initK == 2 else ((initB as f64) if initK == 1 else 0.0));
    } else if (wtCode == WT_I64) {
      globSec.writeByte(0x42);
      emitI64(globSec, initB if initK == 1 else (0 as i64));
    } else {
      globSec.writeByte(0x41);
      emitI32(globSec, (initB as i32) if initK == 1 else 0);
    }
    globSec.writeByte(0x0b);
  }
  // __bump
  if (isFlat64()) {
    globSec.writeByte(WT_I64); globSec.writeByte(0x01);
    globSec.writeByte(0x42); emitI64(globSec, bumpStart as i64); globSec.writeByte(0x0b);
    globSec.writeByte(WT_I64); globSec.writeByte(0x01);
    globSec.writeByte(0x42); emitI64(globSec, 0 as i64 if sharedMem else (stackBase as i64)); globSec.writeByte(0x0b);
    if (sharedMem) {
      globSec.writeByte(WT_I64); globSec.writeByte(0x01);
      globSec.writeByte(0x42); emitI64(globSec, 0 as i64); globSec.writeByte(0x0b);
    }
  } else {
    globSec.writeByte(WT_I32); globSec.writeByte(0x01);
    globSec.writeByte(0x41); emitI32(globSec, bumpStart); globSec.writeByte(0x0b);
    // __sp (0 in sharedMem mode for lazy per-thread stack init)
    globSec.writeByte(WT_I32); globSec.writeByte(0x01);
    globSec.writeByte(0x41); emitI32(globSec, 0 if sharedMem else stackBase); globSec.writeByte(0x0b);
    if (sharedMem) {
      // __spLimit
      globSec.writeByte(WT_I32); globSec.writeByte(0x01);
      globSec.writeByte(0x41); emitI32(globSec, 0); globSec.writeByte(0x0b);
    }
  }
  emitSection(out, 6, globSec);

  // 7. Export section (memory + exported functions + optional table)
  let expCount = 1 + (1 if (needTable && totalFnCount > 0) else 0);
  for (let i = 0; i < fnCount; i += 1) {
    let f = mod.getFunc(i);
    if (f.linkage == LINK_EXPORT) expCount += 1;
  }
  let expSec = newScratchBufPool1(512);
  emitU32(expSec, expCount);
  emitName(expSec, "memory" as u8*, 6);
  expSec.writeByte(0x02);
  emitU32(expSec, 0);
  for (let i = 0; i < fnCount; i += 1) {
    let f = mod.getFunc(i);
    if (f.linkage == LINK_EXPORT) {
      emitName(expSec, f.namePtr as u8*, f.nameLen);
      expSec.writeByte(0x00);
      emitU32(expSec, fnMap[i]);
    }
  }
  if (needTable && totalFnCount > 0) {
    emitName(expSec, "__indirect_function_table" as u8*, 25);
    expSec.writeByte(0x01);
    emitU32(expSec, 0);
  }
  emitSection(out, 7, expSec);

  // 9. Element section
  if (needTable && totalFnCount > 0) {
    let elSec = newScratchBufPool1(totalFnCount * 4 + 16);
    emitU32(elSec, 1);
    elSec.writeByte(0x00);
    elSec.writeByte(0x41); emitI32(elSec, 0); elSec.writeByte(0x0b);
    emitU32(elSec, totalFnCount);
    for (let w = 0; w < totalFnCount; w += 1) {
      emitU32(elSec, w);
    }
    emitSection(out, 9, elSec);
  }

  // 10. Code section
  let emitNames = getEmitWasmNames();
  let localNamesSub: ByteBuffer? = null;
  let localNamesFnCount = 0;
  let lineTableSecBuf: ByteBuffer? = null;
  let lineTableFnCount = 0;
  if (emitNames) {
    localNamesSub = newScratchBufPool1(2048);
    lineTableSecBuf = newScratchBufPool1(2048);
  }
  if (defCount > 0) {
    let wbcActive = !emitNames && !sharedMem && !usesSharedThreads && (gWbcInPtr != 0 || gWbcRecordOut);
    let modCtxLo: u64 = WBC_FNV_OFF;
    let modCtxHi: u64 = WBC_MIX2_OFF;
    let wbcInValid = false;
    let wbcInEntries: usize = 0;
    let wbcInPayload: usize = 0;
    let wbcInBodyLen: i32 = 0;
    let wbcHtMask: i32 = 0;
    let wbcHtKeyLo: u64* = 0 as u64*;
    let wbcHtKeyHi: u64* = 0 as u64*;
    let wbcHtIdx: i32* = 0 as i32*;
    let wbcKeyLoBox: u64* = 0 as u64*;
    let wbcKeyHiBox: u64* = 0 as u64*;
    let wbcRecCount: i32 = 0;
    let wbcRecKeyLo: u64* = 0 as u64*;
    let wbcRecKeyHi: u64* = 0 as u64*;
    let wbcRecSecOff: i32* = 0 as i32*;
    let wbcRecLen: i32* = 0 as i32*;
    let wbcRecSlotDelta: i32* = 0 as i32*;
    let wbcRecPayTotal: i32 = 0;
    let wbcMissCount: i32 = 0;

    if (wbcActive) {
      let cLoBox = scratchAllocPool(1, 8) as u64*;
      let cHiBox = scratchAllocPool(1, 8) as u64*;
      cLoBox[0] = WBC_FNV_OFF;
      cHiBox[0] = WBC_MIX2_OFF;
      let ctxVals = scratchAllocPool(1, 20 * 4) as i32*;
      ctxVals[0] = WBC_VERSION;
      ctxVals[1] = 1 if sharedMem else 0;
      ctxVals[2] = 1 if importMem else 0;
      ctxVals[3] = 1 if needTable else 0;
      ctxVals[4] = bumpGlobalIdx;
      ctxVals[5] = spGlobalIdx;
      ctxVals[6] = spLimitGlobalIdx;
      ctxVals[7] = stackBase;
      ctxVals[8] = stackLimit;
      ctxVals[9] = bumpStart;
      ctxVals[10] = bumpMemAddr;
      ctxVals[11] = allocFnWasmIdx;
      ctxVals[12] = scratchAllocWasmIdx;
      ctxVals[13] = wgMemBase;
      ctxVals[14] = typeCall1Idx;
      ctxVals[15] = typeCallRangeIdx;
      ctxVals[16] = gcStructCount;
      ctxVals[17] = 1 if gWasmRelaxedSimd else 0;
      ctxVals[18] = 1 if getWasmTailCall() else 0;
      ctxVals[19] = getStackAlignment();
      wbcHashI32Arr(cLoBox, cHiBox, ctxVals, 20);
      cLoBox[0] = wbcMix1(cLoBox[0], gWbcCompilerFp);
      cHiBox[0] = wbcMix2(cHiBox[0], gWbcCompilerFp);
      if (mod.tyCount > 0) {
        wbcHashI32Arr(cLoBox, cHiBox, mod.tyKind, mod.tyCount);
        wbcHashI32Arr(cLoBox, cHiBox, mod.tyBits, mod.tyCount);
        wbcHashI32Arr(cLoBox, cHiBox, mod.tyElem, mod.tyCount);
        wbcHashI32Arr(cLoBox, cHiBox, mod.tyLenOrRank, mod.tyCount);
        wbcHashI32Arr(cLoBox, cHiBox, mod.tyExtraStart, mod.tyCount);
      }
      if (mod.structCount > 0) {
        wbcHashI32Arr(cLoBox, cHiBox, structToGcTypeIdx, mod.structCount);
      }
      modCtxLo = cLoBox[0];
      modCtxHi = cHiBox[0];
      wbcKeyLoBox = scratchAllocPool(1, 8) as u64*;
      wbcKeyHiBox = scratchAllocPool(1, 8) as u64*;

      if (gWbcInPtr != 0 && gWbcInLen >= WBC_HEADER_BYTES + 4) {
        let magic = wbcReadLeU32(gWbcInPtr) as i32;
        let ver = wbcReadLeU32(gWbcInPtr + (4 as usize)) as i32;
        let eCnt = wbcReadLeU32(gWbcInPtr + (8 as usize)) as i32;
        let bLen = wbcReadLeU32(gWbcInPtr + (12 as usize)) as i32;
        let hdrFp = wbcReadLeU64(gWbcInPtr + (16 as usize));
        let bodyEnd = gWbcInLen - 4;
        if (
          magic == WBC_MAGIC &&
          ver == WBC_VERSION &&
          hdrFp == gWbcCompilerFp &&
          eCnt >= 0 &&
          bLen >= 0 &&
          eCnt <= (bodyEnd - WBC_HEADER_BYTES) / WBC_ENTRY_BYTES &&
          WBC_HEADER_BYTES + eCnt * WBC_ENTRY_BYTES + bLen == bodyEnd &&
          wbcFnv32(gWbcInPtr, bodyEnd) == wbcReadLeU32(gWbcInPtr + (bodyEnd as usize))
        ) {
          wbcInEntries = gWbcInPtr + (WBC_HEADER_BYTES as usize);
          wbcInPayload = wbcInEntries + ((eCnt * WBC_ENTRY_BYTES) as usize);
          wbcInBodyLen = bLen;
          let htCap = 16;
          while (htCap < eCnt * 2) htCap = htCap * 2;
          wbcHtMask = htCap - 1;
          wbcHtKeyLo = scratchAllocPool(1, (htCap as usize) * 8) as u64*;
          wbcHtKeyHi = scratchAllocPool(1, (htCap as usize) * 8) as u64*;
          wbcHtIdx = scratchAllocPool(1, (htCap as usize) * 4) as i32*;
          for (let h = 0; h < htCap; h += 1) wbcHtIdx[h] = -1;
          for (let e = 0; e < eCnt; e += 1) {
            let ep = wbcInEntries + ((e * WBC_ENTRY_BYTES) as usize);
            let kLo = wbcReadLeU64(ep);
            let kHi = wbcReadLeU64(ep + (8 as usize));
            let slot = ((kLo ^ (kLo >> (32 as u64)) ^ kHi ^ (kHi >> (32 as u64))) as i32) & wbcHtMask;
            while (wbcHtIdx[slot] >= 0) slot = (slot + 1) & wbcHtMask;
            wbcHtKeyLo[slot] = kLo;
            wbcHtKeyHi[slot] = kHi;
            wbcHtIdx[slot] = e;
          }
          wbcInValid = true;
        }
      }
      if (gWbcRecordOut) {
        wbcRecKeyLo = scratchAllocPool(1, ((defCount + 1) as usize) * 8) as u64*;
        wbcRecKeyHi = scratchAllocPool(1, ((defCount + 1) as usize) * 8) as u64*;
        wbcRecSecOff = scratchAllocPool(1, ((defCount + 1) as usize) * 4) as i32*;
        wbcRecLen = scratchAllocPool(1, ((defCount + 1) as usize) * 4) as i32*;
        wbcRecSlotDelta = scratchAllocPool(1, ((defCount + 1) as usize) * 4) as i32*;
      }
    }

    let codeSecInitCapI32 = (wbcInBodyLen + 8192) if (wbcInValid && wbcInBodyLen > 0) else 16384;
    let codeSec = newScratchBufPool1(codeSecInitCapI32 as isize);
    let sharedVb = newScratchBufPool1(64);
    let sharedBodyBuf = newScratchBufPool1(4096);
    let sharedOutBuf = newScratchBufPool1(4096);
    emitU32(codeSec, defCount);
    for (let i = 0; i < fnCount; i += 1) {
      let f = mod.getFunc(i);
      if (f.linkage == LINK_IMPORT && (f.fnFlags & FN_FLAG_VARIADIC) == 0) continue;
      if (f.linkage == LINK_IMPORT) {
        sharedVb.clear();
        emitU32(sharedVb, 0); // 0 extra locals
        sharedVb.writeByte(0x00); // unreachable (variadic C import not callable on WASM)
        sharedVb.writeByte(0x0b); // end
        emitU32(codeSec, sharedVb.len);
        codeSec.writeBytes(sharedVb.data, sharedVb.len);
        continue;
      }
      if (vdispSigIdx[i] >= 0) {
        sharedVb.clear();
        emitU32(sharedVb, 0); // 0 extra locals
        for (let pi = 1; pi < f.paramCount; pi += 1) {
          sharedVb.writeByte(0x20); emitU32(sharedVb, pi);
        }
        sharedVb.writeByte(0x20); emitU32(sharedVb, 0); // __fp
        unsafe { if (f.paramCount > 0 && mirIsI64(mod, f.valTy[0])) sharedVb.writeByte(0xa7); }
        sharedVb.writeByte(0x11); emitU32(sharedVb, vdispSigIdx[i]); sharedVb.writeByte(0x00); // call_indirect
        sharedVb.writeByte(0x0b); // end
        emitU32(codeSec, sharedVb.len);
        codeSec.writeBytes(sharedVb.data, sharedVb.len);
        if (emitNames && localNamesSub != null && f.paramCount > 0) {
          emitU32(localNamesSub, fnMap[i]);
          emitU32(localNamesSub, f.paramCount);
          for (let li = 0; li < f.paramCount; li += 1) {
            emitU32(localNamesSub, li);
            emitIndexedLocalName(localNamesSub, 112, li); // 'p'
          }
          localNamesFnCount += 1;
        }
        continue;
      }
      let isPoolInt = isMirPoolInternalFn(f, i, allocMirIdx);
      let slotBefore = staticSlotCursor[0];
      let secOffBefore = codeSec.len as i32;
      if (wbcActive) {
        wbcHashFuncKey(mod, f, modCtxLo, modCtxHi, fnMap, fnHasRetSlot, isPoolInt, slotBefore, wbcKeyLoBox, wbcKeyHiBox);
        let kLo = wbcKeyLoBox[0];
        let kHi = wbcKeyHiBox[0];
        if (wbcInValid) {
          let slot = ((kLo ^ (kLo >> (32 as u64)) ^ kHi ^ (kHi >> (32 as u64))) as i32) & wbcHtMask;
          let hitIdx = -1;
          while (true) {
            let ei = wbcHtIdx[slot];
            if (ei < 0) break;
            if (wbcHtKeyLo[slot] == kLo && wbcHtKeyHi[slot] == kHi) {
              hitIdx = ei;
              break;
            }
            slot = (slot + 1) & wbcHtMask;
          }
          if (hitIdx >= 0) {
            let ep = wbcInEntries + ((hitIdx * WBC_ENTRY_BYTES) as usize);
            let bOff = wbcReadLeU32(ep + (16 as usize)) as i32;
            let bLen = wbcReadLeU32(ep + (20 as usize)) as i32;
            let sDelta = wbcReadLeU32(ep + (24 as usize)) as i32;
            if (bOff >= 0 && bLen > 0 && bOff <= wbcInBodyLen && bLen <= wbcInBodyLen - bOff) {
              codeSec.writeBytes((wbcInPayload + (bOff as usize)) as u8*, bLen);
              staticSlotCursor[0] = slotBefore + sDelta;
              if (gWbcRecordOut) {
                wbcRecKeyLo[wbcRecCount] = kLo;
                wbcRecKeyHi[wbcRecCount] = kHi;
                wbcRecSecOff[wbcRecCount] = secOffBefore;
                wbcRecLen[wbcRecCount] = bLen;
                wbcRecSlotDelta[wbcRecCount] = sDelta;
                wbcRecPayTotal += bLen;
                wbcRecCount += 1;
              }
              continue;
            }
          }
        }
        wbcMissCount += 1;
      }
      let fnAllocIdx = -1 if isPoolInt else allocFnWasmIdx;
      let fnSpillAllocIdx = -1 if isPoolInt else (scratchAllocWasmIdx if scratchAllocWasmIdx >= 0 else allocFnWasmIdx);
      let fnScMark = scratchMark();
      sharedBodyBuf.clear();
      sharedOutBuf.clear();
      let ctx = new WasmMirFnCtx(
        mod,
        f,
        sharedBodyBuf,
        sharedOutBuf,
        fnMap,
        fnTypeIdx,
        bumpGlobalIdx,
        spGlobalIdx,
        spLimitGlobalIdx,
        stackBase,
        stackLimit,
        bumpStart,
        bumpMemAddr,
        sharedMem,
        sharedGlobalsBase,
        sharedGlobalsInitFlagAddr,
        hasNonZeroSharedGlobal,
        spawnFnIdx,
        tidFnIdx,
        joinFnIdx,
        fnAllocIdx,
        fnSpillAllocIdx,
        staticSlotCursor,
        wgMemBase,
        typeCall1Idx,
        typeCallRangeIdx,
        fnHasRetSlot,
        structToGcTypeIdx
      );
      let body = ctx.emitFunctionBody();
      emitU32(codeSec, body.len);
      codeSec.writeBytes(body.data, body.len);
      if (wbcActive && gWbcRecordOut) {
        let totalEntLen = (codeSec.len as i32) - secOffBefore;
        wbcRecKeyLo[wbcRecCount] = wbcKeyLoBox[0];
        wbcRecKeyHi[wbcRecCount] = wbcKeyHiBox[0];
        wbcRecSecOff[wbcRecCount] = secOffBefore;
        wbcRecLen[wbcRecCount] = totalEntLen;
        wbcRecSlotDelta[wbcRecCount] = staticSlotCursor[0] - slotBefore;
        wbcRecPayTotal += totalEntLen;
        wbcRecCount += 1;
      }
      if (emitNames && localNamesSub != null && ctx.totalLocals > 0) {
        emitU32(localNamesSub, fnMap[i]);
        emitU32(localNamesSub, ctx.totalLocals);
        for (let li = 0; li < f.paramCount; li += 1) {
          emitU32(localNamesSub, li);
          emitIndexedLocalName(localNamesSub, 112, li); // 'p'
        }
        for (let li = f.paramCount; li < ctx.totalLocals; li += 1) {
          emitU32(localNamesSub, li);
          emitIndexedLocalName(localNamesSub, 118, li - f.paramCount); // 'v'
        }
        localNamesFnCount += 1;
      }
      if (emitNames && lineTableSecBuf != null && ctx.lineCount > 0) {
        emitU32(lineTableSecBuf, fnMap[i]);
        emitU32(lineTableSecBuf, ctx.declLine);
        emitU32(lineTableSecBuf, ctx.lineCount);
        let hdrLen = ctx.localsHeaderLen;
        for (let li = 0; li < ctx.lineCount; li += 1) {
          emitU32(lineTableSecBuf, hdrLen + ctx.lineOffs[li]);
          emitU32(lineTableSecBuf, ctx.lineNums[li]);
          emitU32(lineTableSecBuf, ctx.lineCols[li]);
        }
        lineTableFnCount += 1;
      }
      scratchReset(fnScMark);
    }
    if (wbcActive) {
      gWbcMisses = wbcMissCount;
      if (gWbcRecordOut && wbcRecCount > 0 && (wbcMissCount > 0 || gWbcForceOut || !wbcInValid)) {
        let bodyEnd = WBC_HEADER_BYTES + wbcRecCount * WBC_ENTRY_BYTES + wbcRecPayTotal;
        let totalLen = bodyEnd + 4;
        let outWbc = scratchAlloc(totalLen as usize);
        wbcWriteLeU32(outWbc, WBC_MAGIC as u32);
        wbcWriteLeU32(outWbc + (4 as usize), WBC_VERSION as u32);
        wbcWriteLeU32(outWbc + (8 as usize), wbcRecCount as u32);
        wbcWriteLeU32(outWbc + (12 as usize), wbcRecPayTotal as u32);
        wbcWriteLeU64(outWbc + (16 as usize), gWbcCompilerFp);
        let entBase = outWbc + (WBC_HEADER_BYTES as usize);
        let payBase = entBase + ((wbcRecCount * WBC_ENTRY_BYTES) as usize);
        let payCursor = 0;
        let codeBase = codeSec.data as usize;
        for (let r = 0; r < wbcRecCount; r += 1) {
          let ep = entBase + ((r * WBC_ENTRY_BYTES) as usize);
          let rl = wbcRecLen[r];
          wbcWriteLeU64(ep, wbcRecKeyLo[r]);
          wbcWriteLeU64(ep + (8 as usize), wbcRecKeyHi[r]);
          wbcWriteLeU32(ep + (16 as usize), payCursor as u32);
          wbcWriteLeU32(ep + (20 as usize), rl as u32);
          wbcWriteLeU32(ep + (24 as usize), wbcRecSlotDelta[r] as u32);
          wbcWriteLeU32(ep + (28 as usize), 0 as u32);
          copyBytes(payBase + (payCursor as usize), codeBase + (wbcRecSecOff[r] as usize), rl as usize);
          payCursor += rl;
        }
        wbcWriteLeU32(outWbc + (bodyEnd as usize), wbcFnv32(outWbc, bodyEnd));
        gWbcOutPtr = outWbc;
        gWbcOutLen = totalLen;
      }
    }
    out.ensure(out.len + codeSec.len + mod.dataLen + mod.strCount * 16 + 1024);
    emitSection(out, 10, codeSec);
  }

  // 11. Data section (one active segment per string literal at its exact offset, NUL-terminated)
  if (mod.strCount > 0) {
    let dataSec = newScratchBufPool1(mod.dataLen + mod.strCount * 12 + 16);
    emitU32(dataSec, mod.strCount);
    for (let si = 0; si < mod.strCount; si += 1) {
      let off = mod.strOffset[si];
      let slen = mod.strLen[si];
      dataSec.writeByte(0x00);
      if (isFlat64()) { dataSec.writeByte(0x42); emitI64(dataSec, off as i64); }
      else { dataSec.writeByte(0x41); emitI32(dataSec, off); }
      dataSec.writeByte(0x0b);
      emitU32(dataSec, slen + 1);
      if (slen > 0) dataSec.writeBytes(mod.strPtr[si] as u8*, slen);
      dataSec.writeByte(0x00);
    }
    emitSection(out, 11, dataSec);
  }

  // 12. Custom "name" section (subsection 1: function names, subsection 2: local names)
  //     and custom "source_lines" line table, gated on --emit-names / --debug.
  if (emitNames && mod.fnCount + threadImpCount > 0) {
    let fnNamesSub = newScratchBufPool1(mod.fnCount * 24 + 64);
    emitU32(fnNamesSub, mod.fnCount + threadImpCount);
    let nIdx = 0;
    for (let i = 0; i < mod.fnCount; i += 1) {
      let f = mod.getFunc(i);
      if (f.linkage == LINK_IMPORT && (f.fnFlags & FN_FLAG_VARIADIC) == 0) {
        emitU32(fnNamesSub, nIdx);
        emitName(fnNamesSub, f.namePtr as u8*, f.nameLen);
        nIdx += 1;
      }
    }
    if (usesSharedThreads) {
      emitU32(fnNamesSub, nIdx); emitName(fnNamesSub, "host_thread_spawn" as u8*, 17); nIdx += 1;
      emitU32(fnNamesSub, nIdx); emitName(fnNamesSub, "host_thread_id" as u8*, 14); nIdx += 1;
      emitU32(fnNamesSub, nIdx); emitName(fnNamesSub, "host_thread_join" as u8*, 16); nIdx += 1;
    }
    for (let i = 0; i < mod.fnCount; i += 1) {
      let f = mod.getFunc(i);
      if (f.linkage != LINK_IMPORT || (f.fnFlags & FN_FLAG_VARIADIC) != 0) {
        emitU32(fnNamesSub, nIdx);
        emitName(fnNamesSub, f.namePtr as u8*, f.nameLen);
        nIdx += 1;
      }
    }
    let nameSec = newScratchBufPool1(fnNamesSub.len + 64);
    emitName(nameSec, "name" as u8*, 4);
    nameSec.writeByte(0x01); // subsection 1: function names
    emitU32(nameSec, fnNamesSub.len);
    nameSec.writeBytes(fnNamesSub.data, fnNamesSub.len);
    if (localNamesSub != null && localNamesFnCount > 0) {
      let locPayload = newScratchBufPool1(localNamesSub.len + 16);
      emitU32(locPayload, localNamesFnCount);
      locPayload.writeBytes(localNamesSub.data, localNamesSub.len);
      nameSec.writeByte(0x02); // subsection 2: local variable names
      emitU32(nameSec, locPayload.len);
      nameSec.writeBytes(locPayload.data, locPayload.len);
    }
    emitSection(out, 0, nameSec);
    if (lineTableSecBuf != null && lineTableFnCount > 0) {
      let srcSec = newScratchBufPool1(lineTableSecBuf.len + 32);
      emitName(srcSec, "source_lines" as u8*, 12);
      emitU32(srcSec, 1); // format version 1
      emitU32(srcSec, lineTableFnCount);
      srcSec.writeBytes(lineTableSecBuf.data, lineTableSecBuf.len);
      emitSection(out, 0, srcSec);
    }
  } }

  scratchResetPool(1, m1);
  return out;
}

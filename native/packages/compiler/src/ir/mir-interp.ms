// SPDX-License-Identifier: AGPL-3.0-or-later
// Concrete reference interpreter for canonical SoA Structured SSA MIR.
// Ported from the legacy AST interpreter (`packages/compiler/backends/interp/interp.ms`)
// to execute `MirModule` / `MirFunc` directly with simulated linear memory,
// per-frame SSA value storage, parallel block-parameter copies, and GC objects.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesEqual, fillBytes, moveBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import { MirFunc, MirModule } from "./mir";
import { bitsToF64, f64ToBits } from "./mir-builder";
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
  instOvfMode,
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
  MIR_OP_GHOST_ASSERT,
  MIR_OP_GLOBAL_ADDR,
  MIR_OP_GLOBAL_LOAD,
  MIR_OP_GLOBAL_STORE,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LINEAR_CONSUME,
  MIR_OP_LINEAR_MAKE,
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
  MIR_OP_UDIV,
  MIR_OP_UREM,
  MIR_OP_XOR,
  MIR_TY_BOOL,
  MIR_TY_BV,
  MIR_TY_DYN,
  MIR_TY_F32,
  MIR_TY_F64,
  MIR_TY_GCREF,
  MIR_TY_INT,
  MIR_TY_PTR,
  MIR_TY_RNG_KEY,
  MIR_TY_SLICE,
  MIR_TY_STRUCT,
  MIR_TY_VEC,
  MIR_TY_VOID,
  OVF_TRAP,
  TERM_BR,
  TERM_JMP,
  TERM_NONE,
  TERM_RET,
  TERM_SWITCH,
  TERM_UNREACHABLE,
  TERM_YIELD,
  TY_MIR_F32,
  TY_MIR_I32,
  TY_MIR_VOID,
} from "./mir-types";
import {
  BUILTIN_CHANGETYPE,
  BUILTIN_CLZ32,
  BUILTIN_CLZ64,
  BUILTIN_CT_DECLASSIFY_I32,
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
  BUILTIN_F64_ABS,
  BUILTIN_F64_CEIL,
  BUILTIN_F64_COPYSIGN,
  BUILTIN_F64_FLOOR,
  BUILTIN_F64_MAX,
  BUILTIN_F64_MIN,
  BUILTIN_F64_NEAREST,
  BUILTIN_F64_SQRT,
  BUILTIN_F64_TRUNC,
  BUILTIN_FN_ADDR,
  BUILTIN_LOAD,
  BUILTIN_MEM_COPY,
  BUILTIN_MEM_FILL,
  BUILTIN_MEM_GROW,
  BUILTIN_MEM_ZEROIZE,
  BUILTIN_MIR_SP_RESTORE,
  BUILTIN_MIR_SP_SAVE,
  BUILTIN_POPCNT32,
  BUILTIN_POPCNT64,
  BUILTIN_ROTL32,
  BUILTIN_ROTL64,
  BUILTIN_ROTR32,
  BUILTIN_ROTR64,
  BUILTIN_SELECT_CT_I32,
  BUILTIN_STORE,
  BUILTIN_TRAP,
  BUILTIN_VOLATILE_LOAD,
  BUILTIN_VOLATILE_STORE,
} from "./types";

// ─── Interpreter Status Codes ────────────────────────────────────────────────
export const MIR_INTERP_OK: i32 = 0;
export const MIR_INTERP_ERR_FN_NOT_FOUND: i32 = 1;
export const MIR_INTERP_ERR_DIV_BY_ZERO: i32 = 2;
export const MIR_INTERP_ERR_UNREACHABLE: i32 = 3;
export const MIR_INTERP_ERR_BAD_BLOCK: i32 = 4;
export const MIR_INTERP_ERR_BAD_OPCODE: i32 = 5;
export const MIR_INTERP_ERR_STACK_OVERFLOW: i32 = 6;
export const MIR_INTERP_ERR_OOB_MEM: i32 = 7;
export const MIR_INTERP_ERR_STEP_LIMIT: i32 = 8;
export const MIR_INTERP_ERR_OVERFLOW: i32 = 9;
export const MIR_INTERP_ERR_BAD_CALL: i32 = 10;
export const MIR_INTERP_ERR_TRAP: i32 = 11;

const DEFAULT_MEM_SIZE: i32 = 262144; // 256 KiB (4 x 64 KiB pages)
const DEFAULT_MAX_MEM: i32 = 4194304; // 4 MiB (64 x 64 KiB pages)
const DEFAULT_MAX_DEPTH: i32 = 256;
const DEFAULT_MAX_STEPS: i32 = 1000000;
const NULL_GUARD_BYTES: i32 = 16;
const WASM_PAGE_BYTES: i32 = 65536;

// ─── IEEE-754 Bit Conversion & Math Helpers ──────────────────────────────────
let gF32Buf: usize = 0;

function ensureF32Buf(): usize {
  if (gF32Buf == 0) {
    unsafe { gF32Buf = alloc(8); }
  }
  return gF32Buf;
}

export function f32ToBits(v: f32): i32 {
  let buf = ensureF32Buf();
  unsafe {
    (buf as f32*)[0] = v;
    return (buf as i32*)[0];
  }
}

export function bitsToF32(bits: i32): f32 {
  let buf = ensureF32Buf();
  unsafe {
    (buf as i32*)[0] = bits;
    return (buf as f32*)[0];
  }
}

function interpAbsF64(x: f64): f64 {
  let bits = f64ToBits(x) & (0x7fffffffffffffff as i64);
  return bitsToF64(bits);
}

function interpCopySignF64(x: f64, y: f64): f64 {
  let xb = f64ToBits(x) & (0x7fffffffffffffff as i64);
  let yb = f64ToBits(y) & ((0x8000000000000000 as u64) as i64);
  return bitsToF64(xb | yb);
}

function interpIsNaNF64(x: f64): bool {
  return x != x;
}

function interpIsInfF64(x: f64): bool {
  let bits = f64ToBits(x) & (0x7fffffffffffffff as i64);
  return bits == ((0x7ff0000000000000 as u64) as i64);
}

function interpTruncF64(x: f64): f64 {
  if (interpIsNaNF64(x) || interpIsInfF64(x)) return x;
  let ax = interpAbsF64(x);
  if (ax >= 4503599627370496.0) return x; // 2^52: already integral
  let i = x as i64;
  let r = i as f64;
  if (r == 0.0) return interpCopySignF64(0.0, x);
  return r;
}

function interpFloorF64(x: f64): f64 {
  if (interpIsNaNF64(x) || interpIsInfF64(x)) return x;
  let t = interpTruncF64(x);
  if (x < t) return t - 1.0;
  return t;
}

function interpCeilF64(x: f64): f64 {
  if (interpIsNaNF64(x) || interpIsInfF64(x)) return x;
  let t = interpTruncF64(x);
  if (x > t) return t + 1.0;
  return t;
}

function interpNearestF64(x: f64): f64 {
  if (interpIsNaNF64(x) || interpIsInfF64(x)) return x;
  let f = interpFloorF64(x);
  let diff = x - f;
  if (diff < 0.5) return f;
  if (diff > 0.5) return f + 1.0;
  // Tie to even
  let half = f * 0.5;
  if (half == interpTruncF64(half)) return f;
  return f + 1.0;
}

function interpMinF64(a: f64, b: f64): f64 {
  if (interpIsNaNF64(a)) return a;
  if (interpIsNaNF64(b)) return b;
  if (a == 0.0 && b == 0.0) {
    let ab = f64ToBits(a);
    let bb = f64ToBits(b);
    if (ab < 0 || bb < 0) return -0.0;
    return 0.0;
  }
  return a if a < b else b;
}

function interpMaxF64(a: f64, b: f64): f64 {
  if (interpIsNaNF64(a)) return a;
  if (interpIsNaNF64(b)) return b;
  if (a == 0.0 && b == 0.0) {
    let ab = f64ToBits(a);
    let bb = f64ToBits(b);
    if (ab >= 0 || bb >= 0) return 0.0;
    return -0.0;
  }
  return a if a > b else b;
}

function interpSqrtF64(x: f64): f64 {
  if (interpIsNaNF64(x)) return x;
  if (x == 0.0) return x;
  if (x < 0.0) return bitsToF64((0x7ff8000000000000 as u64) as i64);
  if (interpIsInfF64(x)) return x;
  // Initial estimate from IEEE-754 exponent halving
  let bits = f64ToBits(x);
  let guessBits = (bits >> (1 as i64)) + ((0x1ff8000000000000 as u64) as i64);
  let g = bitsToF64(guessBits);
  if (g <= 0.0) g = 1.0;
  for (let i = 0; i < 8; i += 1) {
    g = 0.5 * (g + x / g);
  }
  return g;
}

function interpFremF64(a: f64, b: f64): f64 {
  if (interpIsNaNF64(a) || interpIsNaNF64(b) || interpIsInfF64(a) || b == 0.0) {
    return bitsToF64((0x7ff8000000000000 as u64) as i64);
  }
  if (interpIsInfF64(b) || a == 0.0) return a;
  let q = interpTruncF64(a / b);
  return a - q * b;
}

// ─── MIR Type Query Helpers ──────────────────────────────────────────────────
function alignUpI32(n: i32, align: i32): i32 {
  if (align <= 1) return n;
  let rem = n % align;
  if (rem == 0) return n;
  return n + (align - rem);
}

function mirTypeBytes(mod: MirModule, ty: i32): i32 {
  if (ty < 0 || ty >= mod.tyCount) return 4;
  unsafe {
    let k = mod.tyKind[ty];
    if (k == MIR_TY_VOID) return 0;
    if (k == MIR_TY_BOOL) return 1;
    if (k == MIR_TY_INT || k == MIR_TY_BV) {
      let bits = mod.tyBits[ty];
      if (bits <= 8) return 1;
      if (bits <= 16) return 2;
      if (bits <= 32) return 4;
      return 8;
    }
    if (k == MIR_TY_F32 || k == MIR_TY_PTR || k == MIR_TY_GCREF) return 4;
    if (k == MIR_TY_F64 || k == MIR_TY_DYN || k == MIR_TY_SLICE) return 8;
    if (k == MIR_TY_RNG_KEY) return 16;
    if (k == MIR_TY_VEC) {
      let bits = mod.tyBits[ty];
      if (bits > 0) return (bits + 7) >> 3;
      return 16;
    }
    if (k == MIR_TY_STRUCT) {
      let sid = mod.tyExtraStart[ty];
      if (sid >= 0 && sid < mod.structCount) {
        let sz = mod.structSize[sid];
        return sz if sz > 0 else 8;
      }
      return 8;
    }
    return 4;
  }
}

function mirTypeBits(mod: MirModule, ty: i32): i32 {
  if (ty < 0 || ty >= mod.tyCount) return 32;
  unsafe {
    let k = mod.tyKind[ty];
    if (k == MIR_TY_BOOL) return 1;
    if (k == MIR_TY_INT || k == MIR_TY_BV) {
      let b = mod.tyBits[ty];
      return b if b > 0 else 32;
    }
    if (k == MIR_TY_F32 || k == MIR_TY_PTR || k == MIR_TY_GCREF) return 32;
    if (k == MIR_TY_F64 || k == MIR_TY_DYN) return 64;
    return 32;
  }
}

function mirTypeIsSigned(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return true;
  unsafe {
    let k = mod.tyKind[ty];
    if (k == MIR_TY_INT) return mod.tyLenOrRank[ty] != 0;
    return false;
  }
}

function mirTypeIsF32(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe { return mod.tyKind[ty] == MIR_TY_F32; }
}

function mirTypeIsF64(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe { return mod.tyKind[ty] == MIR_TY_F64; }
}

function mirTypeIsFloat(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe {
    let k = mod.tyKind[ty];
    return k == MIR_TY_F32 || k == MIR_TY_F64;
  }
}

function mirTypeIs64Int(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe {
    let k = mod.tyKind[ty];
    return (k == MIR_TY_INT || k == MIR_TY_BV) && mod.tyBits[ty] > 32;
  }
}

function maskForBits(bits: i32): u64 {
  if (bits <= 0) return 0 as u64;
  if (bits >= 64) return 0xffffffffffffffff as u64;
  return ((1 as u64) << (bits as u64)) - (1 as u64);
}

function signExtendBits(v: i64, bits: i32): i64 {
  if (bits <= 0 || bits >= 64) return v;
  let shift = (64 - bits) as i64;
  return (v << shift) >> shift;
}

function normalizeInt(mod: MirModule, ty: i32, v: i64): i64 {
  if (ty < 0 || ty >= mod.tyCount) return signExtendBits(v, 32);
  unsafe {
    let k = mod.tyKind[ty];
    if (k == MIR_TY_BOOL) return (1 as i64) if v != (0 as i64) else (0 as i64);
    if (k == MIR_TY_PTR || k == MIR_TY_GCREF) return v & (0xffffffff as i64);
    if (k == MIR_TY_INT || k == MIR_TY_BV) {
      let bits = mod.tyBits[ty];
      if (bits <= 0 || bits >= 64) return v;
      if (k == MIR_TY_INT && mod.tyLenOrRank[ty] != 0) {
        return signExtendBits(v, bits);
      }
      return ((v as u64) & maskForBits(bits)) as i64;
    }
    return v;
  }
}

function asFloatVal(mod: MirModule, ty: i32, raw: i64): f64 {
  if (mirTypeIsF32(mod, ty)) return bitsToF32(raw as i32) as f64;
  return bitsToF64(raw);
}

function fromFloatVal(mod: MirModule, ty: i32, v: f64): i64 {
  if (mirTypeIsF32(mod, ty)) return (f32ToBits(v as f32) as u32) as i64;
  return f64ToBits(v);
}

// ─── MIR Interpreter Engine ──────────────────────────────────────────────────
export class MirInterp {
  mod: MirModule;

  // Simulated linear memory
  mem: u8*;
  memSize: i32;
  memCap: i32;
  memMaxCap: i32;
  dataEnd: i32;
  stackBase: i32;
  stackPtr: i32;
  heapBase: i32;
  heapPtr: i32;

  // String and global address tables
  strAddrs: i32*;
  globalAddrs: i32*;

  // Simple GC object table (1-based handle; 0 = null)
  gcCap: i32;
  gcCount: i32;
  gcFieldPtrs: usize*;
  gcFieldCounts: i32*;

  // Execution limits & state
  maxDepth: i32;
  maxSteps: i32;
  depth: i32;
  steps: i32;
  errCode: i32;
  errMsg: String;
  retVal: i64;

  constructor(mod: MirModule) {
    this.mod = mod;
    this.maxDepth = DEFAULT_MAX_DEPTH;
    this.maxSteps = DEFAULT_MAX_STEPS;
    this.depth = 0;
    this.steps = 0;
    this.errCode = MIR_INTERP_OK;
    this.errMsg = "";
    this.retVal = 0 as i64;

    this.memMaxCap = DEFAULT_MAX_MEM;
    this.memSize = DEFAULT_MEM_SIZE;
    this.memCap = DEFAULT_MEM_SIZE;
    unsafe {
      this.mem = alloc(DEFAULT_MEM_SIZE as usize) as u8*;
      zeroBytes(this.mem as usize, DEFAULT_MEM_SIZE as usize);
    }

    this.strAddrs = 0 as i32*;
    this.globalAddrs = 0 as i32*;
    this.dataEnd = NULL_GUARD_BYTES;
    this.stackBase = 0;
    this.stackPtr = 0;
    this.heapBase = 0;
    this.heapPtr = 0;

    this.gcCap = 16;
    this.gcCount = 0;
    unsafe {
      this.gcFieldPtrs = alloc((16 as usize) * sizeof(usize)) as usize*;
      this.gcFieldCounts = alloc((16 as usize) * 4) as i32*;
    }

    this.layoutStaticMemory();
    this.initGlobals();
  }

  private ensureMemBytes(need: i32): bool {
    if (need <= this.memSize) return true;
    if (need > this.memMaxCap) return false;
    let newSz = this.memSize;
    while (newSz < need) {
      newSz = newSz + WASM_PAGE_BYTES;
    }
    if (newSz > this.memMaxCap) newSz = this.memMaxCap;
    if (newSz > this.memCap) {
      unsafe {
        let np = alloc(newSz as usize) as u8*;
        zeroBytes(np as usize, newSz as usize);
        moveBytes(np as usize, this.mem as usize, this.memSize as usize);
        this.mem = np;
      }
      this.memCap = newSz;
    }
    this.memSize = newSz;
    return need <= this.memSize;
  }

  private layoutStaticMemory(): void {
    let mod = this.mod;
    let cursor = NULL_GUARD_BYTES;

    // Strings
    if (mod.strCount > 0) {
      unsafe { this.strAddrs = alloc((mod.strCount as usize) * 4) as i32*; }
      for (let i = 0; i < mod.strCount; i += 1) {
        unsafe {
          let slen = mod.strLen[i];
          let sptr = mod.strPtr[i];
          cursor = alignUpI32(cursor, 8);
          let need = cursor + slen + 1;
          if (!this.ensureMemBytes(need)) {
            this.fail(MIR_INTERP_ERR_OOB_MEM, "out of memory laying out strings");
            return;
          }
          this.strAddrs[i] = cursor;
          if (slen > 0 && sptr != 0) {
            moveBytes((this.mem as usize) + (cursor as usize), sptr, slen as usize);
          }
          this.mem[cursor + slen] = 0u8;
          cursor = need;
        }
      }
    }

    // Globals
    if (mod.globalCount > 0) {
      unsafe { this.globalAddrs = alloc((mod.globalCount as usize) * 4) as i32*; }
      for (let i = 0; i < mod.globalCount; i += 1) {
        unsafe {
          let gTy = mod.globalTy[i];
          let gBytes = mirTypeBytes(mod, gTy);
          let allocBytes = gBytes if gBytes >= 8 else 8;
          cursor = alignUpI32(cursor, 8);
          if (!this.ensureMemBytes(cursor + allocBytes)) {
            this.fail(MIR_INTERP_ERR_OOB_MEM, "out of memory laying out globals");
            return;
          }
          this.globalAddrs[i] = cursor;
          cursor = cursor + allocBytes;
        }
      }
    }

    this.dataEnd = alignUpI32(cursor, 16);
    this.stackBase = this.dataEnd;
    this.stackPtr = this.stackBase;
    // Reserve upper half of initial memory for persistent bump heap (imm64==2 or 4).
    this.heapBase = alignUpI32(this.memSize >> 1, 16);
    if (this.heapBase < this.stackBase + 16384) {
      this.heapBase = alignUpI32(this.stackBase + 16384, 16);
    }
    this.ensureMemBytes(this.heapBase + 16384);
    this.heapPtr = this.heapBase;
  }

  private initGlobals(): void {
    let mod = this.mod;
    for (let i = 0; i < mod.globalCount; i += 1) {
      unsafe {
        let addr = this.globalAddrs[i];
        let gTy = mod.globalTy[i];
        let ik = mod.globalInitKind[i] as i32;
        let bits = mod.globalInitBits[i];
        if (ik == 0) {
          let gBytes = mirTypeBytes(mod, gTy);
          zeroBytes((this.mem as usize) + (addr as usize), (gBytes if gBytes > 0 else 8) as usize);
        } else if (ik == 2) {
          // Float initializer: stored as f64 bits in globalInitBits
          if (mirTypeIsF32(mod, gTy)) {
            let fv = bitsToF64(bits) as f32;
            this.storeRaw(addr, TY_MIR_F32, (f32ToBits(fv) as u32) as i64);
          } else {
            this.storeRaw(addr, gTy, bits);
          }
        } else {
          this.storeRaw(addr, gTy, bits);
        }
      }
    }
  }

  reset(): void {
    this.depth = 0;
    this.steps = 0;
    this.errCode = MIR_INTERP_OK;
    this.errMsg = "";
    this.retVal = 0 as i64;
    this.stackPtr = this.stackBase;
    this.heapPtr = this.heapBase;
    this.gcCount = 0;
    unsafe {
      if (this.memSize > this.stackBase) {
        zeroBytes((this.mem as usize) + (this.stackBase as usize), (this.memSize - this.stackBase) as usize);
      }
    }
    this.initGlobals();
  }

  private fail(code: i32, msg: String): i32 {
    if (this.errCode == MIR_INTERP_OK) {
      this.errCode = code;
      this.errMsg = msg;
    }
    return this.errCode;
  }

  private allocStack(bytes: i32): i32 {
    let sz = bytes if bytes > 0 else 8;
    let aligned = alignUpI32(sz, 8);
    let addr = alignUpI32(this.stackPtr, 8);
    let nextSp = addr + aligned;
    if (nextSp > this.heapBase) {
      this.fail(MIR_INTERP_ERR_STACK_OVERFLOW, "stack overflow in MIR interpreter");
      return 0;
    }
    unsafe { zeroBytes((this.mem as usize) + (addr as usize), aligned as usize); }
    this.stackPtr = nextSp;
    return addr;
  }

  private allocHeap(bytes: i32): i32 {
    let sz = bytes if bytes > 0 else 8;
    let aligned = alignUpI32(sz, 8);
    let addr = alignUpI32(this.heapPtr, 8);
    let nextHp = addr + aligned;
    if (!this.ensureMemBytes(nextHp)) {
      this.fail(MIR_INTERP_ERR_OOB_MEM, "heap out of memory in MIR interpreter");
      return 0;
    }
    unsafe { zeroBytes((this.mem as usize) + (addr as usize), aligned as usize); }
    this.heapPtr = nextHp;
    return addr;
  }

  private checkRange(addr: i32, len: i32): bool {
    if (addr < 0 || len < 0) return false;
    if (addr > this.memSize) return false;
    return len <= (this.memSize - addr);
  }

  private loadRaw(addr: i32, ty: i32): i64 {
    let sz = mirTypeBytes(this.mod, ty);
    if (sz <= 0) return 0 as i64;
    if (!this.checkRange(addr, sz)) {
      this.fail(MIR_INTERP_ERR_OOB_MEM, "memory load out of bounds");
      return 0 as i64;
    }
    unsafe {
      let base = (this.mem as usize) + (addr as usize);
      if (ty == TY_MIR_F32 || mirTypeIsF32(this.mod, ty)) {
        return (((base as i32*)[0]) as u32) as i64;
      }
      if (mirTypeIsF64(this.mod, ty)) {
        return (base as i64*)[0];
      }
      let signed = mirTypeIsSigned(this.mod, ty);
      if (sz == 1) {
        let u = (base as u8*)[0];
        if (signed) return ((u as i8) as i64);
        return u as i64;
      }
      if (sz == 2) {
        let b0 = (base as u8*)[0] as i32;
        let b1 = (base as u8*)[1] as i32;
        let u = b0 | (b1 << 8);
        if (signed) return ((u as i16) as i64);
        return u as i64;
      }
      if (sz == 4) {
        let v = (base as i32*)[0];
        if (signed) return v as i64;
        return (v as u32) as i64;
      }
      return (base as i64*)[0];
    }
  }

  private storeRaw(addr: i32, ty: i32, val: i64): void {
    let sz = mirTypeBytes(this.mod, ty);
    if (sz <= 0) return;
    if (!this.checkRange(addr, sz)) {
      this.fail(MIR_INTERP_ERR_OOB_MEM, "memory store out of bounds");
      return;
    }
    unsafe {
      let base = (this.mem as usize) + (addr as usize);
      if (sz == 1) {
        (base as u8*)[0] = val as u8;
      } else if (sz == 2) {
        (base as u8*)[0] = (val & (0xff as i64)) as u8;
        (base as u8*)[1] = ((val >> (8 as i64)) & (0xff as i64)) as u8;
      } else if (sz == 4) {
        (base as i32*)[0] = val as i32;
      } else {
        (base as i64*)[0] = val;
      }
    }
  }

  // ─── Public Inspection & Memory Helpers ────────────────────────────────────
  findFunc(name: String): i32 {
    let mod = this.mod;
    for (let i = 0; i < mod.fnCount; i += 1) {
      let fn = mod.getFunc(i);
      if (fn.nameLen == (name.len as i32) && bytesEqual(fn.namePtr, name.data as usize, fn.nameLen as usize)) {
        return i;
      }
    }
    return -1;
  }

  resultI32(): i32 { return this.retVal as i32; }
  resultU32(): u32 { return (this.retVal & (0xffffffff as i64)) as u32; }
  resultI64(): i64 { return this.retVal; }
  resultU64(): u64 { return this.retVal as u64; }
  resultBool(): bool { return this.retVal != (0 as i64); }
  resultF32(): f32 { return bitsToF32(this.retVal as i32); }
  resultF64(): f64 { return bitsToF64(this.retVal); }

  readGlobalI64(idx: i32): i64 {
    if (idx < 0 || idx >= this.mod.globalCount) return 0 as i64;
    unsafe { return this.loadRaw(this.globalAddrs[idx], this.mod.globalTy[idx]); }
  }

  readGlobalI32(idx: i32): i32 {
    return this.readGlobalI64(idx) as i32;
  }

  readGlobalF64(idx: i32): f64 {
    return bitsToF64(this.readGlobalI64(idx));
  }

  writeGlobalI64(idx: i32, val: i64): void {
    if (idx < 0 || idx >= this.mod.globalCount) return;
    unsafe { this.storeRaw(this.globalAddrs[idx], this.mod.globalTy[idx], val); }
  }

  readMemU8(addr: i32): u8 {
    if (!this.checkRange(addr, 1)) return 0u8;
    unsafe { return this.mem[addr]; }
  }

  readMemI32(addr: i32): i32 {
    if (!this.checkRange(addr, 4)) return 0;
    unsafe { return (((this.mem as usize) + (addr as usize)) as i32*)[0]; }
  }

  readMemI64(addr: i32): i64 {
    if (!this.checkRange(addr, 8)) return 0 as i64;
    unsafe { return (((this.mem as usize) + (addr as usize)) as i64*)[0]; }
  }

  readMemF64(addr: i32): f64 {
    return bitsToF64(this.readMemI64(addr));
  }

  writeMemU8(addr: i32, v: u8): void {
    if (!this.checkRange(addr, 1)) return;
    unsafe { this.mem[addr] = v; }
  }

  writeMemI32(addr: i32, v: i32): void {
    if (!this.checkRange(addr, 4)) return;
    unsafe { (((this.mem as usize) + (addr as usize)) as i32*)[0] = v; }
  }

  writeMemI64(addr: i32, v: i64): void {
    if (!this.checkRange(addr, 8)) return;
    unsafe { (((this.mem as usize) + (addr as usize)) as i64*)[0] = v; }
  }

  // ─── GC Object Helpers ─────────────────────────────────────────────────────
  private gcAllocObj(fieldCount: i32): i32 {
    let id = this.gcCount;
    if (id + 1 > this.gcCap) {
      let nc = this.gcCap * 2;
      unsafe {
        let np = alloc((nc as usize) * sizeof(usize)) as usize*;
        let ncArr = alloc((nc as usize) * 4) as i32*;
        for (let i = 0; i < this.gcCount; i += 1) {
          np[i] = this.gcFieldPtrs[i];
          ncArr[i] = this.gcFieldCounts[i];
        }
        this.gcFieldPtrs = np;
        this.gcFieldCounts = ncArr;
      }
      this.gcCap = nc;
    }
    let fc = fieldCount if fieldCount > 0 else 1;
    unsafe {
      let fields = alloc((fc as usize) * 8) as i64*;
      zeroBytes(fields as usize, (fc as usize) * 8);
      this.gcFieldPtrs[id] = fields as usize;
      this.gcFieldCounts[id] = fc;
    }
    this.gcCount = id + 1;
    return id + 1; // 1-based handle
  }

  // ─── Arithmetic, Comparison, Cast, Builtin Evaluators ──────────────────────
  private evalIntBinary(op: i32, ty: i32, flags: i32, lvRaw: i64, rvRaw: i64): i64 {
    let is64 = mirTypeIs64Int(this.mod, ty);
    let checkOvf = instOvfMode(flags) == OVF_TRAP && mirTypeIsSigned(this.mod, ty);
    if (is64) {
      let lu = lvRaw as u64;
      let ru = rvRaw as u64;
      switch (op) {
        case MIR_OP_ADD: {
          let r = (lu + ru) as i64;
          if (checkOvf && ((lvRaw > 0 && rvRaw > 0 && r < 0) || (lvRaw < 0 && rvRaw < 0 && r > 0))) {
            this.fail(MIR_INTERP_ERR_OVERFLOW, "signed i64 add overflow");
          }
          return r;
        }
        case MIR_OP_SUB: {
          let r = (lu - ru) as i64;
          if (checkOvf && ((lvRaw > 0 && rvRaw < 0 && r < 0) || (lvRaw < 0 && rvRaw > 0 && r > 0))) {
            this.fail(MIR_INTERP_ERR_OVERFLOW, "signed i64 sub overflow");
          }
          return r;
        }
        case MIR_OP_MUL: {
          let r = (lu * ru) as i64;
          if (checkOvf && lvRaw != (0 as i64) && (r / lvRaw) != rvRaw) {
            this.fail(MIR_INTERP_ERR_OVERFLOW, "signed i64 mul overflow");
          }
          return r;
        }
        case MIR_OP_SDIV: {
          if (rvRaw == (0 as i64)) {
            this.fail(MIR_INTERP_ERR_DIV_BY_ZERO, "division by zero");
            return 0 as i64;
          }
          let minI64 = ((0x8000000000000000 as u64) as i64);
          if (lvRaw == minI64 && rvRaw == (-1 as i64)) {
            this.fail(MIR_INTERP_ERR_OVERFLOW, "signed i64 division overflow");
            return 0 as i64;
          }
          return lvRaw / rvRaw;
        }
        case MIR_OP_UDIV: {
          if (ru == (0 as u64)) {
            this.fail(MIR_INTERP_ERR_DIV_BY_ZERO, "unsigned division by zero");
            return 0 as i64;
          }
          return (lu / ru) as i64;
        }
        case MIR_OP_SREM: {
          if (rvRaw == (0 as i64)) {
            this.fail(MIR_INTERP_ERR_DIV_BY_ZERO, "remainder by zero");
            return 0 as i64;
          }
          let minI64 = ((0x8000000000000000 as u64) as i64);
          if (lvRaw == minI64 && rvRaw == (-1 as i64)) return 0 as i64;
          return lvRaw % rvRaw;
        }
        case MIR_OP_UREM: {
          if (ru == (0 as u64)) {
            this.fail(MIR_INTERP_ERR_DIV_BY_ZERO, "unsigned remainder by zero");
            return 0 as i64;
          }
          return (lu % ru) as i64;
        }
        case MIR_OP_AND: return lvRaw & rvRaw;
        case MIR_OP_OR: return lvRaw | rvRaw;
        case MIR_OP_XOR: return lvRaw ^ rvRaw;
        case MIR_OP_SHL: return (lu << (ru & (63 as u64))) as i64;
        case MIR_OP_ASHR: return lvRaw >> (rvRaw & (63 as i64));
        case MIR_OP_LSHR: return (lu >> (ru & (63 as u64))) as i64;
        default: return 0 as i64;
      }
    }

    let l32 = lvRaw as i32;
    let r32 = rvRaw as i32;
    let lu32 = l32 as u32;
    let ru32 = r32 as u32;
    let res32: i32 = 0;
    switch (op) {
      case MIR_OP_ADD: {
        res32 = (lu32 + ru32) as i32;
        if (checkOvf && ((l32 > 0 && r32 > 0 && res32 < 0) || (l32 < 0 && r32 < 0 && res32 > 0))) {
          this.fail(MIR_INTERP_ERR_OVERFLOW, "signed i32 add overflow");
        }
        break;
      }
      case MIR_OP_SUB: {
        res32 = (lu32 - ru32) as i32;
        if (checkOvf && ((l32 > 0 && r32 < 0 && res32 < 0) || (l32 < 0 && r32 > 0 && res32 > 0))) {
          this.fail(MIR_INTERP_ERR_OVERFLOW, "signed i32 sub overflow");
        }
        break;
      }
      case MIR_OP_MUL: {
        let wide = (l32 as i64) * (r32 as i64);
        res32 = wide as i32;
        if (checkOvf && wide != (res32 as i64)) {
          this.fail(MIR_INTERP_ERR_OVERFLOW, "signed i32 mul overflow");
        }
        break;
      }
      case MIR_OP_SDIV: {
        if (r32 == 0) {
          this.fail(MIR_INTERP_ERR_DIV_BY_ZERO, "division by zero");
          return 0 as i64;
        }
        if (l32 == (-2147483647 - 1) && r32 == -1) {
          this.fail(MIR_INTERP_ERR_OVERFLOW, "signed i32 division overflow");
          return 0 as i64;
        }
        res32 = l32 / r32;
        break;
      }
      case MIR_OP_UDIV: {
        if (ru32 == (0 as u32)) {
          this.fail(MIR_INTERP_ERR_DIV_BY_ZERO, "unsigned division by zero");
          return 0 as i64;
        }
        res32 = (lu32 / ru32) as i32;
        break;
      }
      case MIR_OP_SREM: {
        if (r32 == 0) {
          this.fail(MIR_INTERP_ERR_DIV_BY_ZERO, "remainder by zero");
          return 0 as i64;
        }
        if (l32 == (-2147483647 - 1) && r32 == -1) {
          res32 = 0;
        } else {
          res32 = l32 % r32;
        }
        break;
      }
      case MIR_OP_UREM: {
        if (ru32 == (0 as u32)) {
          this.fail(MIR_INTERP_ERR_DIV_BY_ZERO, "unsigned remainder by zero");
          return 0 as i64;
        }
        res32 = (lu32 % ru32) as i32;
        break;
      }
      case MIR_OP_AND: res32 = l32 & r32; break;
      case MIR_OP_OR: res32 = l32 | r32; break;
      case MIR_OP_XOR: res32 = l32 ^ r32; break;
      case MIR_OP_SHL: res32 = (lu32 << (ru32 & (31 as u32))) as i32; break;
      case MIR_OP_ASHR: res32 = l32 >> (r32 & 31); break;
      case MIR_OP_LSHR: res32 = (lu32 >> (ru32 & (31 as u32))) as i32; break;
      default: break;
    }
    return normalizeInt(this.mod, ty, res32 as i64);
  }

  private evalICmp(cc: i32, opTy: i32, lvRaw: i64, rvRaw: i64): i64 {
    let is64 = mirTypeIs64Int(this.mod, opTy);
    let ls: i64 = lvRaw if is64 else (lvRaw as i32) as i64;
    let rs: i64 = rvRaw if is64 else (rvRaw as i32) as i64;
    let lu: u64 = (lvRaw as u64) if is64 else ((lvRaw as u32) as u64);
    let ru: u64 = (rvRaw as u64) if is64 else ((rvRaw as u32) as u64);
    let res = false;
    switch (cc) {
      case MIR_CC_EQ: res = lu == ru; break;
      case MIR_CC_NE: res = lu != ru; break;
      case MIR_CC_SLT: res = ls < rs; break;
      case MIR_CC_SLE: res = ls <= rs; break;
      case MIR_CC_SGT: res = ls > rs; break;
      case MIR_CC_SGE: res = ls >= rs; break;
      case MIR_CC_ULT: res = lu < ru; break;
      case MIR_CC_ULE: res = lu <= ru; break;
      case MIR_CC_UGT: res = lu > ru; break;
      case MIR_CC_UGE: res = lu >= ru; break;
      default: res = false; break;
    }
    return (1 as i64) if res else (0 as i64);
  }

  private evalFCmp(cc: i32, opTy: i32, lvRaw: i64, rvRaw: i64): i64 {
    let lf = asFloatVal(this.mod, opTy, lvRaw);
    let rf = asFloatVal(this.mod, opTy, rvRaw);
    let res = false;
    switch (cc) {
      case MIR_CC_EQ: res = lf == rf; break;
      case MIR_CC_NE: res = lf != rf; break;
      case MIR_CC_SLT:
      case MIR_CC_ULT: res = lf < rf; break;
      case MIR_CC_SLE:
      case MIR_CC_ULE: res = lf <= rf; break;
      case MIR_CC_SGT:
      case MIR_CC_UGT: res = lf > rf; break;
      case MIR_CC_SGE:
      case MIR_CC_UGE: res = lf >= rf; break;
      default: res = false; break;
    }
    return (1 as i64) if res else (0 as i64);
  }

  private evalCast(kind: i32, srcTy: i32, dstTy: i32, raw: i64): i64 {
    let mod = this.mod;
    switch (kind) {
      case CAST_BITCAST: {
        let srcF32 = mirTypeIsF32(mod, srcTy);
        let dstF32 = mirTypeIsF32(mod, dstTy);
        let srcF64 = mirTypeIsF64(mod, srcTy);
        let dstF64 = mirTypeIsF64(mod, dstTy);
        if (srcF32 && !dstF32) return normalizeInt(mod, dstTy, (raw as u32) as i64);
        if (!srcF32 && dstF32) return (raw & (0xffffffff as i64));
        if (srcF64 && !dstF64) return normalizeInt(mod, dstTy, raw);
        if (!srcF64 && dstF64) return raw;
        return normalizeInt(mod, dstTy, raw);
      }
      case CAST_SEXT: {
        let sbits = mirTypeBits(mod, srcTy);
        let sext = signExtendBits(raw, sbits);
        return normalizeInt(mod, dstTy, sext);
      }
      case CAST_ZEXT: {
        let sbits = mirTypeBits(mod, srcTy);
        let zext = ((raw as u64) & maskForBits(sbits)) as i64;
        return normalizeInt(mod, dstTy, zext);
      }
      case CAST_TRUNC: {
        return normalizeInt(mod, dstTy, raw);
      }
      case CAST_SITOFP: {
        let sbits = mirTypeBits(mod, srcTy);
        let sv = signExtendBits(raw, sbits);
        return fromFloatVal(mod, dstTy, sv as f64);
      }
      case CAST_UITOFP: {
        let sbits = mirTypeBits(mod, srcTy);
        let uv = (raw as u64) & maskForBits(sbits);
        return fromFloatVal(mod, dstTy, uv as f64);
      }
      case CAST_FPTOSI: {
        let fv = asFloatVal(mod, srcTy, raw);
        let iv = fv as i64;
        return normalizeInt(mod, dstTy, iv);
      }
      case CAST_FPTOUI: {
        let fv = asFloatVal(mod, srcTy, raw);
        if (mirTypeIs64Int(mod, dstTy)) {
          return (fv as u64) as i64;
        }
        return normalizeInt(mod, dstTy, ((fv as u32) as i64));
      }
      case CAST_FPEXT: {
        let fv = asFloatVal(mod, srcTy, raw);
        return fromFloatVal(mod, dstTy, fv);
      }
      case CAST_FPTRUNC: {
        let fv = asFloatVal(mod, srcTy, raw);
        return fromFloatVal(mod, dstTy, fv);
      }
      case CAST_PTRTOINT: {
        return normalizeInt(mod, dstTy, raw & (0xffffffff as i64));
      }
      case CAST_INTTOPTR: {
        return raw & (0xffffffff as i64);
      }
      default: {
        return raw;
      }
    }
  }

  private evalBuiltin(id: i32, fn: MirFunc, ty: i32, ast: i32, ac: i32, vals: i64*): i64 {
    unsafe {
      let a0 = vals[fn.argPool[ast]] if ac >= 1 else (0 as i64);
      let a1 = vals[fn.argPool[ast + 1]] if ac >= 2 else (0 as i64);
      let a2 = vals[fn.argPool[ast + 2]] if ac >= 3 else (0 as i64);
      switch (id) {
        case BUILTIN_LOAD:
        case BUILTIN_VOLATILE_LOAD:
          return this.loadRaw(a0 as i32, ty);
        case BUILTIN_STORE:
        case BUILTIN_VOLATILE_STORE: {
          if (ac >= 2) {
            let vTy = fn.valTy[fn.argPool[ast + 1]];
            this.storeRaw(a0 as i32, vTy, a1);
          }
          return 0 as i64;
        }
        case BUILTIN_CHANGETYPE:
        case BUILTIN_CT_DECLASSIFY_I32:
          return a0;
        case BUILTIN_SELECT_CT_I32:
          return a1 if a0 != (0 as i64) else a2;
        case BUILTIN_MEM_COPY: {
          let dst = a0 as i32;
          let src = a1 as i32;
          let len = a2 as i32;
          if (!this.checkRange(dst, len) || !this.checkRange(src, len)) {
            this.fail(MIR_INTERP_ERR_OOB_MEM, "mem.copy out of bounds");
            return 0 as i64;
          }
          moveBytes((this.mem as usize) + (dst as usize), (this.mem as usize) + (src as usize), len as usize);
          return 0 as i64;
        }
        case BUILTIN_MEM_FILL: {
          let dst = a0 as i32;
          let val = a1 as u8;
          let len = a2 as i32;
          if (!this.checkRange(dst, len)) {
            this.fail(MIR_INTERP_ERR_OOB_MEM, "mem.fill out of bounds");
            return 0 as i64;
          }
          fillBytes((this.mem as usize) + (dst as usize), val, len as usize);
          return 0 as i64;
        }
        case BUILTIN_MEM_ZEROIZE: {
          let dst = a0 as i32;
          let len = a1 as i32;
          if (!this.checkRange(dst, len)) {
            this.fail(MIR_INTERP_ERR_OOB_MEM, "mem.zeroize out of bounds");
            return 0 as i64;
          }
          zeroBytes((this.mem as usize) + (dst as usize), len as usize);
          return 0 as i64;
        }
        case BUILTIN_MEM_GROW: {
          let oldPages = this.memSize / WASM_PAGE_BYTES;
          let delta = a0 as i32;
          if (delta < 0) return -1 as i64;
          if (delta == 0) return oldPages as i64;
          let need = this.memSize + delta * WASM_PAGE_BYTES;
          if (!this.ensureMemBytes(need)) return -1 as i64;
          return oldPages as i64;
        }
        case BUILTIN_FN_ADDR:
          return a0;
        case BUILTIN_MIR_SP_SAVE:
          return this.stackPtr as i64;
        case BUILTIN_MIR_SP_RESTORE: {
          let sp = a0 as i32;
          if (sp >= this.stackBase && sp <= this.heapBase) {
            this.stackPtr = sp;
          }
          return 0 as i64;
        }
        case BUILTIN_TRAP: {
          this.fail(MIR_INTERP_ERR_TRAP, "executed trap builtin");
          return 0 as i64;
        }
        case BUILTIN_F64_SQRT: return f64ToBits(interpSqrtF64(bitsToF64(a0)));
        case BUILTIN_F64_FLOOR: return f64ToBits(interpFloorF64(bitsToF64(a0)));
        case BUILTIN_F64_CEIL: return f64ToBits(interpCeilF64(bitsToF64(a0)));
        case BUILTIN_F64_NEAREST: return f64ToBits(interpNearestF64(bitsToF64(a0)));
        case BUILTIN_F64_TRUNC: return f64ToBits(interpTruncF64(bitsToF64(a0)));
        case BUILTIN_F64_ABS: return f64ToBits(interpAbsF64(bitsToF64(a0)));
        case BUILTIN_F64_MIN: return f64ToBits(interpMinF64(bitsToF64(a0), bitsToF64(a1)));
        case BUILTIN_F64_MAX: return f64ToBits(interpMaxF64(bitsToF64(a0), bitsToF64(a1)));
        case BUILTIN_F64_COPYSIGN: return f64ToBits(interpCopySignF64(bitsToF64(a0), bitsToF64(a1)));
        case BUILTIN_F32_SQRT: return (f32ToBits(interpSqrtF64(bitsToF32(a0 as i32) as f64) as f32) as u32) as i64;
        case BUILTIN_F32_FLOOR: return (f32ToBits(interpFloorF64(bitsToF32(a0 as i32) as f64) as f32) as u32) as i64;
        case BUILTIN_F32_CEIL: return (f32ToBits(interpCeilF64(bitsToF32(a0 as i32) as f64) as f32) as u32) as i64;
        case BUILTIN_F32_NEAREST: return (f32ToBits(interpNearestF64(bitsToF32(a0 as i32) as f64) as f32) as u32) as i64;
        case BUILTIN_F32_TRUNC: return (f32ToBits(interpTruncF64(bitsToF32(a0 as i32) as f64) as f32) as u32) as i64;
        case BUILTIN_F32_ABS: return (f32ToBits(interpAbsF64(bitsToF32(a0 as i32) as f64) as f32) as u32) as i64;
        case BUILTIN_F32_MIN: return (f32ToBits(interpMinF64(bitsToF32(a0 as i32) as f64, bitsToF32(a1 as i32) as f64) as f32) as u32) as i64;
        case BUILTIN_F32_MAX: return (f32ToBits(interpMaxF64(bitsToF32(a0 as i32) as f64, bitsToF32(a1 as i32) as f64) as f32) as u32) as i64;
        case BUILTIN_F32_COPYSIGN: return (f32ToBits(interpCopySignF64(bitsToF32(a0 as i32) as f64, bitsToF32(a1 as i32) as f64) as f32) as u32) as i64;
        case BUILTIN_POPCNT32: {
          let ux = a0 as u32;
          let c = 0;
          while (ux != (0 as u32)) { ux = ux & (ux - (1 as u32)); c += 1; }
          return c as i64;
        }
        case BUILTIN_POPCNT64: {
          let ux = a0 as u64;
          let c = 0;
          while (ux != (0 as u64)) { ux = ux & (ux - (1 as u64)); c += 1; }
          return c as i64;
        }
        case BUILTIN_CTZ32: {
          let ux = a0 as u32;
          if (ux == (0 as u32)) return 32 as i64;
          let c = 0;
          while ((ux & (1 as u32)) == (0 as u32)) { ux = ux >> (1 as u32); c += 1; }
          return c as i64;
        }
        case BUILTIN_CTZ64: {
          let ux = a0 as u64;
          if (ux == (0 as u64)) return 64 as i64;
          let c = 0;
          while ((ux & (1 as u64)) == (0 as u64)) { ux = ux >> (1 as u64); c += 1; }
          return c as i64;
        }
        case BUILTIN_CLZ32: {
          let ux = a0 as u32;
          if (ux == (0 as u32)) return 32 as i64;
          let c = 0;
          let top = (0x80000000 as u32);
          while ((ux & top) == (0 as u32)) { ux = ux << (1 as u32); c += 1; }
          return c as i64;
        }
        case BUILTIN_CLZ64: {
          let ux = a0 as u64;
          if (ux == (0 as u64)) return 64 as i64;
          let c = 0;
          let top = (0x8000000000000000 as u64);
          while ((ux & top) == (0 as u64)) { ux = ux << (1 as u64); c += 1; }
          return c as i64;
        }
        case BUILTIN_ROTL32: {
          let ux = a0 as u32;
          let s = (a1 as u32) & (31 as u32);
          let rs = ((0 as u32) - s) & (31 as u32);
          return (((ux << s) | (ux >> rs)) as u64) as i64;
        }
        case BUILTIN_ROTL64: {
          let ux = a0 as u64;
          let s = (a1 as u64) & (63 as u64);
          let rs = ((0 as u64) - s) & (63 as u64);
          return ((ux << s) | (ux >> rs)) as i64;
        }
        case BUILTIN_ROTR32: {
          let ux = a0 as u32;
          let s = (a1 as u32) & (31 as u32);
          let ls = ((0 as u32) - s) & (31 as u32);
          return (((ux >> s) | (ux << ls)) as u64) as i64;
        }
        case BUILTIN_ROTR64: {
          let ux = a0 as u64;
          let s = (a1 as u64) & (63 as u64);
          let ls = ((0 as u64) - s) & (63 as u64);
          return ((ux >> s) | (ux << ls)) as i64;
        }
        default: {
          this.fail(MIR_INTERP_ERR_BAD_OPCODE, "unsupported MIR builtin");
          return 0 as i64;
        }
      }
    }
  }

  // ─── Core Function Execution Loop ──────────────────────────────────────────
  private execFunc(fnIdx: i32, callArgs: i64*, callArgc: i32): i64 {
    let mod = this.mod;
    if (fnIdx < 0 || fnIdx >= mod.fnCount) {
      this.fail(MIR_INTERP_ERR_FN_NOT_FOUND, "function index out of bounds");
      return 0 as i64;
    }
    if (this.depth >= this.maxDepth) {
      this.fail(MIR_INTERP_ERR_STACK_OVERFLOW, "call stack depth exceeded");
      return 0 as i64;
    }
    let fn = mod.getFunc(fnIdx);
    if (fn.blkCount <= 0) {
      this.fail(MIR_INTERP_ERR_BAD_BLOCK, "function has no basic blocks");
      return 0 as i64;
    }

    let savedSp = this.stackPtr;
    this.depth += 1;

    let vc = fn.valCount if fn.valCount > 0 else 1;
    let vals: i64* = 0 as i64*;
    let tmpArgs: i64* = 0 as i64*;
    let callBufCap = 8;
    let callBuf: i64* = 0 as i64*;
    unsafe {
      vals = alloc((vc as usize) * 8) as i64*;
      zeroBytes(vals as usize, (vc as usize) * 8);
      tmpArgs = alloc(64 * 8) as i64*;
      callBuf = alloc((callBufCap as usize) * 8) as i64*;
    }
    let tmpCap = 64;

    // Bind function parameters
    let pCount = fn.paramCount;
    let pStart = fn.paramValStart;
    for (let p = 0; p < pCount; p += 1) {
      if (p < callArgc) {
        let pv = pStart + p;
        unsafe {
          let pTy = fn.valTy[pv];
          if (mirTypeIsFloat(mod, pTy)) {
            vals[pv] = callArgs[p];
          } else {
            vals[pv] = normalizeInt(mod, pTy, callArgs[p]);
          }
        }
      }
    }

    let curBlk = 0;
    let result: i64 = 0 as i64;
    let running = true;

    while (running && this.errCode == MIR_INTERP_OK) {
      if (curBlk < 0 || curBlk >= fn.blkCount) {
        this.fail(MIR_INTERP_ERR_BAD_BLOCK, "basic block index out of bounds");
        break;
      }

      // Execute instructions in block
      let ii: i32 = 0;
      unsafe { ii = fn.blkFirstInst[curBlk]; }
      while (ii >= 0 && this.errCode == MIR_INTERP_OK) {
        this.steps += 1;
        if (this.steps > this.maxSteps) {
          this.fail(MIR_INTERP_ERR_STEP_LIMIT, "interpreter step limit exceeded");
          break;
        }
        unsafe {
          let op = fn.instOp[ii] as i32;
          let flags = fn.instFlags[ii] as i32;
          let ty = fn.instTy[ii];
          let dst = fn.instDstVal[ii];
          let ast = fn.instArgStart[ii];
          let ac = fn.instArgCount[ii] as i32;
          let ex = fn.instExtra[ii];
          let imm = fn.instImm64[ii];
          let nextIi = fn.instNext[ii];

          switch (op) {
            case MIR_OP_NOP:
            case MIR_OP_PROVED_GUARD:
            case MIR_OP_GHOST_ASSERT:
            case MIR_OP_FENCE:
            case MIR_OP_BARRIER:
            case MIR_OP_LINEAR_CONSUME:
              break;

            case MIR_OP_LINEAR_MAKE: {
              if (dst >= 0) vals[dst] = 1 as i64;
              break;
            }

            case MIR_OP_CONST_INT: {
              if (dst >= 0) vals[dst] = normalizeInt(mod, ty, imm);
              break;
            }

            case MIR_OP_CONST_BOOL: {
              if (dst >= 0) vals[dst] = (1 as i64) if imm != (0 as i64) else (0 as i64);
              break;
            }

            case MIR_OP_CONST_FLOAT: {
              if (dst >= 0) {
                if (mirTypeIsF32(mod, ty)) {
                  let f32v = bitsToF64(imm) as f32;
                  vals[dst] = (f32ToBits(f32v) as u32) as i64;
                } else {
                  vals[dst] = imm;
                }
              }
              break;
            }

            case MIR_OP_CONST_NULL: {
              if (dst >= 0) vals[dst] = 0 as i64;
              break;
            }

            case MIR_OP_STR_ADDR: {
              if (dst >= 0) {
                if (ex >= 0 && ex < mod.strCount) {
                  vals[dst] = this.strAddrs[ex] as i64;
                } else if (imm >= (0 as i64) && (imm as i32) < this.memSize) {
                  vals[dst] = imm;
                } else {
                  vals[dst] = 0 as i64;
                }
              }
              break;
            }

            case MIR_OP_FN_ADDR: {
              if (dst >= 0) {
                vals[dst] = ex as i64 if (ex >= 0 && ex < mod.fnCount) else imm;
              }
              break;
            }

            case MIR_OP_COPY: {
              if (dst >= 0 && ac >= 1) vals[dst] = vals[fn.argPool[ast]];
              break;
            }

            case MIR_OP_SELECT:
            case MIR_OP_SELECT_CT: {
              if (dst >= 0 && ac >= 3) {
                let cond = vals[fn.argPool[ast]];
                vals[dst] = vals[fn.argPool[ast + 1]] if cond != (0 as i64) else vals[fn.argPool[ast + 2]];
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
              if (dst >= 0 && ac >= 2) {
                let lv = vals[fn.argPool[ast]];
                let rv = vals[fn.argPool[ast + 1]];
                vals[dst] = this.evalIntBinary(op, ty, flags, lv, rv);
              }
              break;
            }

            case MIR_OP_NEG: {
              if (dst >= 0 && ac >= 1) {
                let v = vals[fn.argPool[ast]];
                if (mirTypeIs64Int(mod, ty)) {
                  vals[dst] = ((0 as u64) - (v as u64)) as i64;
                } else {
                  let r32 = ((0 as u32) - (v as u32)) as i32;
                  vals[dst] = normalizeInt(mod, ty, r32 as i64);
                }
              }
              break;
            }

            case MIR_OP_BITNOT: {
              if (dst >= 0 && ac >= 1) {
                let v = vals[fn.argPool[ast]];
                vals[dst] = normalizeInt(mod, ty, ~v);
              }
              break;
            }

            case MIR_OP_LNOT: {
              if (dst >= 0 && ac >= 1) {
                let v = vals[fn.argPool[ast]];
                vals[dst] = (1 as i64) if v == (0 as i64) else (0 as i64);
              }
              break;
            }

            case MIR_OP_FADD:
            case MIR_OP_FSUB:
            case MIR_OP_FMUL:
            case MIR_OP_FDIV:
            case MIR_OP_FREM: {
              if (dst >= 0 && ac >= 2) {
                let lf = asFloatVal(mod, ty, vals[fn.argPool[ast]]);
                let rf = asFloatVal(mod, ty, vals[fn.argPool[ast + 1]]);
                let rfOut = 0.0;
                if (op == MIR_OP_FADD) rfOut = lf + rf;
                else if (op == MIR_OP_FSUB) rfOut = lf - rf;
                else if (op == MIR_OP_FMUL) rfOut = lf * rf;
                else if (op == MIR_OP_FDIV) rfOut = lf / rf;
                else rfOut = interpFremF64(lf, rf);
                vals[dst] = fromFloatVal(mod, ty, rfOut);
              }
              break;
            }

            case MIR_OP_FMA: {
              if (dst >= 0 && ac >= 3) {
                let af = asFloatVal(mod, ty, vals[fn.argPool[ast]]);
                let bf = asFloatVal(mod, ty, vals[fn.argPool[ast + 1]]);
                let cf = asFloatVal(mod, ty, vals[fn.argPool[ast + 2]]);
                vals[dst] = fromFloatVal(mod, ty, af * bf + cf);
              }
              break;
            }

            case MIR_OP_FNEG: {
              if (dst >= 0 && ac >= 1) {
                let v = asFloatVal(mod, ty, vals[fn.argPool[ast]]);
                vals[dst] = fromFloatVal(mod, ty, -v);
              }
              break;
            }

            case MIR_OP_ICMP: {
              if (dst >= 0 && ac >= 2) {
                let lvIdx = fn.argPool[ast];
                let rvIdx = fn.argPool[ast + 1];
                vals[dst] = this.evalICmp(ex, fn.valTy[lvIdx], vals[lvIdx], vals[rvIdx]);
              }
              break;
            }

            case MIR_OP_FCMP: {
              if (dst >= 0 && ac >= 2) {
                let lvIdx = fn.argPool[ast];
                let rvIdx = fn.argPool[ast + 1];
                vals[dst] = this.evalFCmp(ex, fn.valTy[lvIdx], vals[lvIdx], vals[rvIdx]);
              }
              break;
            }

            case MIR_OP_CAST: {
              if (dst >= 0 && ac >= 1) {
                let srcIdx = fn.argPool[ast];
                vals[dst] = this.evalCast(ex, fn.valTy[srcIdx], ty, vals[srcIdx]);
              }
              break;
            }

            case MIR_OP_STACK_SLOT: {
              if (dst >= 0) {
                let sz = ex;
                if (sz <= 0) {
                  let eTy = TY_MIR_I32;
                  if (ty >= 0 && ty < mod.tyCount && mod.tyKind[ty] == MIR_TY_PTR) {
                    eTy = mod.tyElem[ty];
                  }
                  sz = mirTypeBytes(mod, eTy);
                  if (sz <= 0) sz = 8;
                }
                let addr = 0;
                if (imm == (2 as i64) || imm == (4 as i64)) {
                  addr = this.allocHeap(sz);
                } else {
                  addr = this.allocStack(sz);
                }
                vals[dst] = addr as i64;
              }
              break;
            }

            case MIR_OP_STACK_LOAD:
            case MIR_OP_LOAD:
            case MIR_OP_ATOMIC_LOAD: {
              if (dst >= 0 && ac >= 1) {
                let addr = vals[fn.argPool[ast]] as i32;
                vals[dst] = this.loadRaw(addr, ty);
              }
              break;
            }

            case MIR_OP_STACK_STORE:
            case MIR_OP_STORE:
            case MIR_OP_ATOMIC_STORE: {
              if (ac >= 2) {
                let addr = vals[fn.argPool[ast]] as i32;
                let vIdx = fn.argPool[ast + 1];
                this.storeRaw(addr, fn.valTy[vIdx], vals[vIdx]);
              }
              break;
            }

            case MIR_OP_ATOMIC_CAS: {
              if (ac >= 3) {
                let addr = vals[fn.argPool[ast]] as i32;
                let expV = vals[fn.argPool[ast + 1]];
                let newV = vals[fn.argPool[ast + 2]];
                let elemTy = ty if ty != TY_MIR_VOID else fn.valTy[fn.argPool[ast + 1]];
                let curV = this.loadRaw(addr, elemTy);
                if (curV == expV) {
                  this.storeRaw(addr, elemTy, newV);
                }
                if (dst >= 0) vals[dst] = curV;
              }
              break;
            }

            case MIR_OP_FIELD_ADDR: {
              if (dst >= 0 && ac >= 1) {
                let baseAddr = vals[fn.argPool[ast]] as i32;
                vals[dst] = ((baseAddr + ex) as u32) as i64;
              }
              break;
            }

            case MIR_OP_INDEX_ADDR: {
              if (dst >= 0 && ac >= 2) {
                let baseAddr = vals[fn.argPool[ast]] as i32;
                let idxVal = vals[fn.argPool[ast + 1]] as i32;
                let stride = ex if ex > 0 else 1;
                vals[dst] = ((baseAddr + idxVal * stride) as u32) as i64;
              }
              break;
            }

            case MIR_OP_GLOBAL_LOAD: {
              if (dst >= 0) {
                if (ex < 0 || ex >= mod.globalCount) {
                  this.fail(MIR_INTERP_ERR_OOB_MEM, "global index out of bounds");
                } else {
                  vals[dst] = this.loadRaw(this.globalAddrs[ex], mod.globalTy[ex]);
                }
              }
              break;
            }

            case MIR_OP_GLOBAL_STORE: {
              if (ac >= 1) {
                if (ex < 0 || ex >= mod.globalCount) {
                  this.fail(MIR_INTERP_ERR_OOB_MEM, "global index out of bounds");
                } else {
                  this.storeRaw(this.globalAddrs[ex], mod.globalTy[ex], vals[fn.argPool[ast]]);
                }
              }
              break;
            }

            case MIR_OP_GLOBAL_ADDR: {
              if (dst >= 0) {
                if (ex < 0 || ex >= mod.globalCount) {
                  this.fail(MIR_INTERP_ERR_OOB_MEM, "global index out of bounds");
                } else {
                  vals[dst] = this.globalAddrs[ex] as i64;
                }
              }
              break;
            }

            case MIR_OP_MEM_COPY: {
              if (ac >= 3) {
                let dstAddr = vals[fn.argPool[ast]] as i32;
                let srcAddr = vals[fn.argPool[ast + 1]] as i32;
                let len = vals[fn.argPool[ast + 2]] as i32;
                if (!this.checkRange(dstAddr, len) || !this.checkRange(srcAddr, len)) {
                  this.fail(MIR_INTERP_ERR_OOB_MEM, "mem.copy out of bounds");
                } else {
                  moveBytes((this.mem as usize) + (dstAddr as usize), (this.mem as usize) + (srcAddr as usize), len as usize);
                }
              }
              break;
            }

            case MIR_OP_MEM_FILL: {
              if (ac >= 3) {
                let dstAddr = vals[fn.argPool[ast]] as i32;
                let fillVal = vals[fn.argPool[ast + 1]] as u8;
                let len = vals[fn.argPool[ast + 2]] as i32;
                if (!this.checkRange(dstAddr, len)) {
                  this.fail(MIR_INTERP_ERR_OOB_MEM, "mem.fill out of bounds");
                } else {
                  fillBytes((this.mem as usize) + (dstAddr as usize), fillVal, len as usize);
                }
              }
              break;
            }

            case MIR_OP_MEM_ZEROIZE: {
              if (ac >= 2) {
                let dstAddr = vals[fn.argPool[ast]] as i32;
                let len = vals[fn.argPool[ast + 1]] as i32;
                if (!this.checkRange(dstAddr, len)) {
                  this.fail(MIR_INTERP_ERR_OOB_MEM, "mem.zeroize out of bounds");
                } else {
                  zeroBytes((this.mem as usize) + (dstAddr as usize), len as usize);
                }
              }
              break;
            }

            case MIR_OP_MEM_GROW: {
              if (dst >= 0 && ac >= 1) {
                let oldPages = this.memSize / WASM_PAGE_BYTES;
                let delta = vals[fn.argPool[ast]] as i32;
                if (delta < 0) {
                  vals[dst] = -1 as i64;
                } else if (delta == 0) {
                  vals[dst] = oldPages as i64;
                } else {
                  let need = this.memSize + delta * WASM_PAGE_BYTES;
                  if (this.ensureMemBytes(need)) {
                    vals[dst] = oldPages as i64;
                  } else {
                    vals[dst] = -1 as i64;
                  }
                }
              }
              break;
            }

            case MIR_OP_CALL: {
              if (ac > callBufCap) {
                callBufCap = ac;
                callBuf = alloc((callBufCap as usize) * 8) as i64*;
              }
              for (let k = 0; k < ac; k += 1) {
                callBuf[k] = vals[fn.argPool[ast + k]];
              }
              let cr = this.execFunc(ex, callBuf, ac);
              if (dst >= 0 && ty != TY_MIR_VOID && this.errCode == MIR_INTERP_OK) {
                vals[dst] = cr;
              }
              break;
            }

            case MIR_OP_CALL_INDIRECT: {
              if (ac < 1) {
                this.fail(MIR_INTERP_ERR_BAD_CALL, "call.indirect missing callee index");
                break;
              }
              let targetFn = vals[fn.argPool[ast]] as i32;
              let cArgc = ac - 1;
              if (cArgc > callBufCap) {
                callBufCap = cArgc;
                callBuf = alloc((callBufCap as usize) * 8) as i64*;
              }
              for (let k = 0; k < cArgc; k += 1) {
                callBuf[k] = vals[fn.argPool[ast + 1 + k]];
              }
              let cr = this.execFunc(targetFn, callBuf, cArgc);
              if (dst >= 0 && ty != TY_MIR_VOID && this.errCode == MIR_INTERP_OK) {
                vals[dst] = cr;
              }
              break;
            }

            case MIR_OP_BUILTIN: {
              let br = this.evalBuiltin(ex, fn, ty, ast, ac, vals);
              if (dst >= 0 && ty != TY_MIR_VOID && this.errCode == MIR_INTERP_OK) {
                vals[dst] = br;
              }
              break;
            }

            case MIR_OP_GC_NEW: {
              if (dst >= 0) {
                let handle = this.gcAllocObj(ac);
                let fPtr = this.gcFieldPtrs[handle - 1] as i64*;
                for (let k = 0; k < ac; k += 1) {
                  fPtr[k] = vals[fn.argPool[ast + k]];
                }
                vals[dst] = handle as i64;
              }
              break;
            }

            case MIR_OP_GC_GET: {
              if (dst >= 0 && ac >= 1) {
                let handle = vals[fn.argPool[ast]] as i32;
                if (handle <= 0 || handle > this.gcCount) {
                  this.fail(MIR_INTERP_ERR_OOB_MEM, "gc.get on null or invalid reference");
                } else if (ex < 0 || ex >= this.gcFieldCounts[handle - 1]) {
                  this.fail(MIR_INTERP_ERR_OOB_MEM, "gc.get field index out of bounds");
                } else {
                  let fPtr = this.gcFieldPtrs[handle - 1] as i64*;
                  vals[dst] = fPtr[ex];
                }
              }
              break;
            }

            case MIR_OP_GC_SET: {
              if (ac >= 2) {
                let handle = vals[fn.argPool[ast]] as i32;
                if (handle <= 0 || handle > this.gcCount) {
                  this.fail(MIR_INTERP_ERR_OOB_MEM, "gc.set on null or invalid reference");
                } else if (ex < 0 || ex >= this.gcFieldCounts[handle - 1]) {
                  this.fail(MIR_INTERP_ERR_OOB_MEM, "gc.set field index out of bounds");
                } else {
                  let fPtr = this.gcFieldPtrs[handle - 1] as i64*;
                  fPtr[ex] = vals[fn.argPool[ast + 1]];
                }
              }
              break;
            }

            default: {
              this.fail(MIR_INTERP_ERR_BAD_OPCODE, "unsupported MIR opcode");
              break;
            }
          }
          ii = nextIi;
        }
      }

      if (this.errCode != MIR_INTERP_OK) break;

      // Execute block terminator
      unsafe {
        let term = fn.blkTermOp[curBlk];
        if (term == TERM_RET || term == TERM_YIELD) {
          let rv = fn.blkRetVal[curBlk];
          if (rv >= 0 && rv < fn.valCount) {
            result = vals[rv];
          } else {
            result = 0 as i64;
          }
          running = false;
        } else if (term == TERM_JMP) {
          let target = fn.blkSucc0[curBlk];
          let aStart = fn.blkArg0Start[curBlk];
          let aCount = fn.blkArg0Count[curBlk];
          if (aCount > tmpCap) {
            tmpCap = aCount;
            tmpArgs = alloc((tmpCap as usize) * 8) as i64*;
          }
          // Parallel copy: snapshot all edge args before updating block params.
          for (let k = 0; k < aCount; k += 1) {
            tmpArgs[k] = vals[fn.argPool[aStart + k]];
          }
          if (target >= 0 && target < fn.blkCount) {
            let pStartT = fn.blkParamStart[target];
            let pCountT = fn.blkParamCount[target];
            let copyCnt = aCount if aCount < pCountT else pCountT;
            for (let k = 0; k < copyCnt; k += 1) {
              vals[fn.argPool[pStartT + k]] = tmpArgs[k];
            }
          }
          curBlk = target;
        } else if (term == TERM_BR) {
          let condIdx = fn.blkCondVal[curBlk];
          let takeThen = (condIdx >= 0 && condIdx < fn.valCount && vals[condIdx] != (0 as i64));
          let target = fn.blkSucc0[curBlk] if takeThen else fn.blkSucc1[curBlk];
          let aStart = fn.blkArg0Start[curBlk] if takeThen else fn.blkArg1Start[curBlk];
          let aCount = fn.blkArg0Count[curBlk] if takeThen else fn.blkArg1Count[curBlk];
          if (aCount > tmpCap) {
            tmpCap = aCount;
            tmpArgs = alloc((tmpCap as usize) * 8) as i64*;
          }
          for (let k = 0; k < aCount; k += 1) {
            tmpArgs[k] = vals[fn.argPool[aStart + k]];
          }
          if (target >= 0 && target < fn.blkCount) {
            let pStartT = fn.blkParamStart[target];
            let pCountT = fn.blkParamCount[target];
            let copyCnt = aCount if aCount < pCountT else pCountT;
            for (let k = 0; k < copyCnt; k += 1) {
              vals[fn.argPool[pStartT + k]] = tmpArgs[k];
            }
          }
          curBlk = target;
        } else if (term == TERM_SWITCH) {
          let condIdx = fn.blkCondVal[curBlk];
          let condVal = vals[condIdx] if (condIdx >= 0 && condIdx < fn.valCount) else (0 as i64);
          let target = fn.blkSucc0[curBlk];
          let swStart = fn.blkSwitchStart[curBlk];
          let swCount = fn.blkSwitchCount[curBlk];
          for (let k = 0; k < swCount; k += 1) {
            if (fn.switchVals[swStart + k] == condVal) {
              target = fn.switchTargets[swStart + k];
              break;
            }
          }
          curBlk = target;
        } else if (term == TERM_UNREACHABLE) {
          this.fail(MIR_INTERP_ERR_UNREACHABLE, "executed unreachable terminator");
          running = false;
        } else if (term == TERM_NONE) {
          this.fail(MIR_INTERP_ERR_BAD_BLOCK, "block has no terminator");
          running = false;
        } else {
          this.fail(MIR_INTERP_ERR_BAD_BLOCK, "unknown block terminator");
          running = false;
        }
      }
    }

    this.stackPtr = savedSp;
    this.depth -= 1;
    return result;
  }

  // ─── Public Entry Points ───────────────────────────────────────────────────
  call(fnIdx: i32, args: i64*, argc: i32): i32 {
    this.errCode = MIR_INTERP_OK;
    this.errMsg = "";
    this.steps = 0;
    this.depth = 0;
    this.retVal = this.execFunc(fnIdx, args, argc);
    return this.errCode;
  }

  callByName(name: String, args: i64*, argc: i32): i32 {
    let idx = this.findFunc(name);
    if (idx < 0) {
      this.errCode = MIR_INTERP_ERR_FN_NOT_FOUND;
      this.errMsg = "function not found";
      this.retVal = 0 as i64;
      return this.errCode;
    }
    return this.call(idx, args, argc);
  }

  call0(fnIdx: i32): i32 {
    return this.call(fnIdx, 0 as i64*, 0);
  }

  call1(fnIdx: i32, a0: i64): i32 {
    let buf: i64* = 0 as i64*;
    unsafe {
      buf = alloc(8) as i64*;
      buf[0] = a0;
    }
    return this.call(fnIdx, buf, 1);
  }

  call2(fnIdx: i32, a0: i64, a1: i64): i32 {
    let buf: i64* = 0 as i64*;
    unsafe {
      buf = alloc(16) as i64*;
      buf[0] = a0;
      buf[1] = a1;
    }
    return this.call(fnIdx, buf, 2);
  }
}

// ─── One-Shot Convenience Helpers ────────────────────────────────────────────
export function mirInterpCall(mod: MirModule, fnIdx: i32, args: i64*, argc: i32, outRet: i64*): i32 {
  let vm = new MirInterp(mod);
  let rc = vm.call(fnIdx, args, argc);
  if (outRet != (0 as i64*)) {
    unsafe { outRet[0] = vm.retVal; }
  }
  return rc;
}

export function mirInterpCallByName(mod: MirModule, name: String, args: i64*, argc: i32, outRet: i64*): i32 {
  let vm = new MirInterp(mod);
  let rc = vm.callByName(name, args, argc);
  if (outRet != (0 as i64*)) {
    unsafe { outRet[0] = vm.retVal; }
  }
  return rc;
}

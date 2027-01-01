// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared constants, ABI/type predicates, diagnostic helpers, Warren Ch. 10
// magic integer division helpers, and loop range-splitting pass for the
// Linux x86-64 MIR emitter (`x64-mir.ms`).
// Stage-0 compatible (zero generics, zero closures, explicit imports).
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { printError } from "@modelscript/std/sys/bootstrap/io";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { MirFunc, MirModule } from "../ir/mir";
import { MirBuilder } from "../ir/mir-builder";
import { mirAnalyzeFunc, mirDominates } from "../ir/mir-cfg";
import { BUILTIN_CALL_INDIRECT1, BUILTIN_CALL_INDIRECT_RANGE, BUILTIN_INLINE_ASM, BUILTIN_LONGJMP, BUILTIN_SETJMP, BUILTIN_STACK_ALLOC, BUILTIN_SYSCALL } from "../ir/types";
import {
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
  MIR_OP_BUILTIN,
  MIR_OP_CALL,
  MIR_OP_CALL_INDIRECT,
  MIR_OP_CONST_BOOL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_CONST_NULL,
  MIR_OP_COPY,
  MIR_OP_FN_ADDR,
  MIR_OP_MEM_COPY,
  MIR_OP_MEM_FILL,
  MIR_OP_MEM_GROW,
  MIR_OP_MEM_ZEROIZE,
  MIR_OP_STACK_SLOT,
  MIR_OP_STR_ADDR,
  MIR_TY_BOOL,
  MIR_TY_F32,
  MIR_TY_F64,
  MIR_TY_INT,
  MIR_TY_PTR,
  MIR_TY_STRUCT,
  MIR_TY_VEC,
  MIR_TY_VOID,
  mirOpName,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
  TERM_SWITCH,
  TY_MIR_F32X4,
  TY_MIR_F32X8,
  TY_MIR_F64X2,
  TY_MIR_F64X4,
  TY_MIR_I16X8,
  TY_MIR_I32X4,
  TY_MIR_I32X8,
  TY_MIR_I64X2,
  TY_MIR_I64X4,
  TY_MIR_I8X16,
  TY_MIR_U32X4,
  TY_MIR_V128,
  TY_MIR_VOID,
} from "../ir/mir-types";
import {
  X64_CC_A,
  X64_CC_AE,
  X64_CC_B,
  X64_CC_BE,
  X64_CC_E,
  X64_CC_G,
  X64_CC_GE,
  X64_CC_L,
  X64_CC_LE,
  X64_CC_NE,
  X64_R8,
  X64_R9,
  X64_RCX,
  X64_RDI,
  X64_RDX,
  X64_RSI,
  X64_XMM0,
  X64_XMM1,
  X64_XMM2,
  X64_XMM3,
  X64_XMM4,
  X64_XMM5,
  X64_XMM6,
  X64_XMM7,
} from "./x64-enc";
import { mirTypeIsFloat, mirTypeIsVec } from "./x64-regalloc";

export const DEFAULT_INIT_MEM_SIZE: i64 = (4 * 1024 * 1024) as i64; // 4 MiB initial RW commit (64 WASM pages)
export const RESERVE_MEM_PRIMARY: i64 = 0x80000000 as i64;          // 2 GiB PROT_NONE reserve (32768 WASM pages)
export const RESERVE_MEM_FALLBACK: i64 = 0x10000000 as i64;         // 256 MiB fallback reserve (4096 WASM pages)
export const WASM_PAGE_SIZE: i64 = 65536 as i64;
export const DEFAULT_STACK_SPAN: i32 = 262144; // 256 KiB shadow stack
export const MAX_THREADS: i32 = 64;
// TLS-prefixed slot layout (48 bytes, 16-byte aligned for %fs TLS self-pointer):
//   [+0]  selfPtr: u64     (&slot itself for `mov rax, fs:[0]`)
//   [+8]  logicalTid: i32  (0 = main, slotIdx+1 = worker)
//   [+12] active: i32      (0 = free, 1 = running, 2 = joining)
//   [+16] osTid: i32       (CLONE_PARENT_SETTID / objMode SYS_GETTID lookup)
//   [+20] joinFutex: i32   (CLONE_CHILD_CLEARTID / FUTEX_WAIT)
//   [+24] sp: u32          (per-thread shadow stack cursor)
//   [+28] spLimit: u32     (retained across slot recycle!)
//   [+32] stackBase: u64   (mmap'd OS stack base)
//   [+40] pad: u64
export const THREAD_SLOT_SIZE: i32 = 48;
export const THREAD_STACK_SIZE: i64 = 1048576 as i64; // 1 MiB per spawned thread

// Linux x86-64 syscall numbers
export const SYS_READ: i32 = 0;
export const SYS_WRITE: i32 = 1;
export const SYS_CLOSE: i32 = 3;
export const SYS_MMAP: i32 = 9;
export const SYS_MPROTECT: i32 = 10;
export const SYS_MUNMAP: i32 = 11;
export const SYS_CLONE: i32 = 56;
export const SYS_EXIT: i32 = 60;
export const SYS_READLINK: i32 = 89;
export const SYS_ARCH_PRCTL: i32 = 158;
export const SYS_GETTID: i32 = 186;
export const SYS_FUTEX: i32 = 202;
export const SYS_GETDENTS64: i32 = 217;
export const SYS_CLOCK_GETTIME: i32 = 228;
export const SYS_EXIT_GROUP: i32 = 231;
export const SYS_OPENAT: i32 = 257;
export const SYS_MKDIRAT: i32 = 258;
export const SYS_NEWFSTATAT: i32 = 262;
export const SYS_UNLINKAT: i32 = 263;

// Linux mmap / clone / futex / arch_prctl flags
export const PROT_NONE: i32 = 0;
export const PROT_RW: i32 = 3; // PROT_READ | PROT_WRITE
export const MAP_PRIV_ANON_NORESERVE: i32 = 0x4022; // MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE
export const CLONE_THREAD_FLAGS: i32 = 0x01310f00;  // VM|FS|FILES|SIGHAND|THREAD|PARENT_SETTID|CHILD_CLEARTID|CHILD_SETTID
export const CLONE_SETTLS: i32 = 0x00080000;
export const ARCH_SET_FS: i32 = 0x1002;
export const FUTEX_WAIT: i32 = 0;
export const FUTEX_WAKE: i32 = 1;

// ─── Type Helpers ────────────────────────────────────────────────────────────
export function x64IsVoid(mod: MirModule, ty: i32): bool {
  if (ty == TY_MIR_VOID || ty < 0 || ty >= mod.tyCount) return true;
  unsafe { return mod.tyKind[ty] == MIR_TY_VOID; }
}

export function x64IsF32(mod: MirModule, ty: i32): bool {
  unsafe { return ty >= 0 && ty < mod.tyCount && mod.tyKind[ty] == MIR_TY_F32; }
}

export function x64IsF64(mod: MirModule, ty: i32): bool {
  unsafe { return ty >= 0 && ty < mod.tyCount && mod.tyKind[ty] == MIR_TY_F64; }
}

export function x64IsVec(mod: MirModule, ty: i32): bool {
  return mirTypeIsVec(mod, ty);
}

export function x64IsXmmVal(mod: MirModule, ty: i32): bool {
  return mirTypeIsFloat(mod, ty) || mirTypeIsVec(mod, ty);
}

export function x64IsI64(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe { let k = mod.tyKind[ty];
  return (k == MIR_TY_INT && mod.tyBits[ty] == 64); }
}

export function x64IsSigned(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe { return mod.tyKind[ty] == MIR_TY_INT && mod.tyLenOrRank[ty] != 0; }
}

export function x64ByteSize(mod: MirModule, ty: i32): i32 {
  if (ty == TY_MIR_F32X8 || ty == TY_MIR_F64X4 || ty == TY_MIR_I32X8 || ty == TY_MIR_I64X4) return 32;
  if (
    ty == TY_MIR_V128 || ty == TY_MIR_F32X4 || ty == TY_MIR_F64X2 || ty == TY_MIR_I32X4 ||
    ty == TY_MIR_I8X16 || ty == TY_MIR_I16X8 || ty == TY_MIR_I64X2 || ty == TY_MIR_U32X4
  ) return 16;
  if (ty < 0 || ty >= mod.tyCount) return 4;
  unsafe { let k = mod.tyKind[ty];
  if (k == MIR_TY_VOID) return 0;
  if (k == MIR_TY_BOOL) return 1;
  if (k == MIR_TY_INT) {
    let bits = mod.tyBits[ty];
    if (bits <= 8) return 1;
    if (bits <= 16) return 2;
    if (bits <= 32) return 4;
    return 8;
  }
  if (k == MIR_TY_F32 || k == MIR_TY_PTR) return 4;
  if (k == MIR_TY_F64) return 8;
  if (k == MIR_TY_VEC) return 32 if mod.tyBits[ty] == 256 else 16;
  if (k == MIR_TY_STRUCT) {
    let si = mod.tyExtraStart[ty];
    if (si >= 0 && si < mod.structCount) return mod.structSize[si];
  } }
  return 8;
}

export function x64MirCcToInt(cc: i32): i32 {
  switch (cc) {
    case MIR_CC_EQ: return X64_CC_E;
    case MIR_CC_NE: return X64_CC_NE;
    case MIR_CC_SLT: return X64_CC_L;
    case MIR_CC_SLE: return X64_CC_LE;
    case MIR_CC_SGT: return X64_CC_G;
    case MIR_CC_SGE: return X64_CC_GE;
    case MIR_CC_ULT: return X64_CC_B;
    case MIR_CC_ULE: return X64_CC_BE;
    case MIR_CC_UGT: return X64_CC_A;
    case MIR_CC_UGE: return X64_CC_AE;
    default: return X64_CC_E;
  }
}

export function x64SwapCc(cc: i32): i32 {
  switch (cc) {
    case X64_CC_L: return X64_CC_G;
    case X64_CC_G: return X64_CC_L;
    case X64_CC_LE: return X64_CC_GE;
    case X64_CC_GE: return X64_CC_LE;
    case X64_CC_B: return X64_CC_A;
    case X64_CC_A: return X64_CC_B;
    case X64_CC_BE: return X64_CC_AE;
    case X64_CC_AE: return X64_CC_BE;
    default: return cc;
  }
}

export function abiIntArgReg(idx: i32): i32 {
  switch (idx) {
    case 0: return X64_RDI;
    case 1: return X64_RSI;
    case 2: return X64_RDX;
    case 3: return X64_RCX;
    case 4: return X64_R8;
    default: return X64_R9;
  }
}

export function abiXmmArgReg(idx: i32): i32 {
  switch (idx) {
    case 0: return X64_XMM0;
    case 1: return X64_XMM1;
    case 2: return X64_XMM2;
    case 3: return X64_XMM3;
    case 4: return X64_XMM4;
    case 5: return X64_XMM5;
    case 6: return X64_XMM6;
    default: return X64_XMM7;
  }
}

export function x64DiagMsg(msg: u8*): void {
  let b = new ByteBuffer(128);
  b.writeString("x64-mir: " as u8*);
  b.writeString(msg);
  b.writeByte(10);
  printError(b.data as usize, b.len as usize);
}

export function x64DiagOp(prefix: u8*, op: i32): void {
  let b = new ByteBuffer(128);
  b.writeString("x64-mir: " as u8*);
  b.writeString(prefix);
  b.writeString(mirOpName(op));
  b.writeString(" (opcode " as u8*);
  b.writeDecimalI32(op);
  b.writeString(")\n" as u8*);
  printError(b.data as usize, b.len as usize);
}

export function x64DiagBuiltin(bid: i32): void {
  let b = new ByteBuffer(128);
  b.writeString("x64-mir: unsupported builtin id " as u8*);
  b.writeDecimalI32(bid);
  b.writeByte(10);
  printError(b.data as usize, b.len as usize);
}

export function x64BytesStartsWith(ptr: usize, len: i32, pfxPtr: usize, pfxLen: i32): bool {
  if (len < pfxLen || ptr == 0) return false;
  return bytesSliceEqual(ptr, pfxLen as usize, pfxPtr, pfxLen as usize);
}

export function x64BytesContains(ptr: usize, len: i32, needlePtr: usize, needleLen: i32): bool {
  if (needleLen <= 0 || len < needleLen || ptr == 0) return false;
  let lim = len - needleLen;
  for (let i = 0; i <= lim; i += 1) {
    if (bytesSliceEqual(ptr + (i as usize), needleLen as usize, needlePtr, needleLen as usize)) return true;
  }
  return false;
}

// ─── Warren Ch. 10 Magic Integer Division Helpers (Zero u128) ───────────────
let gMagVal: u64 = 0 as u64;
let gMagShift: i32 = 0;
let gMagAdd: i32 = 0;

export function getMagVal(): u64 { return gMagVal; }
export function getMagShift(): i32 { return gMagShift; }
export function getMagAdd(): i32 { return gMagAdd; }

export function calcMagicU32(d: u32): void {
  let d64: u64 = d as u64;
  let two31: u64 = (1 as u64) << (31 as u64);
  let two32: u64 = (1 as u64) << (32 as u64);
  let t: u64 = two32 - (1 as u64);
  let nc: u64 = t - (two32 % d64);
  let p: i32 = 31;
  let q1: u64 = two31 / nc;
  let r1: u64 = two31 - q1 * nc;
  let q2: u64 = (two31 - (1 as u64)) / d64;
  let r2: u64 = (two31 - (1 as u64)) - q2 * d64;
  let addF: i32 = 0;
  let delta: u64 = 0 as u64;
  while (true) {
    p += 1;
    if (r1 >= nc - r1) {
      q1 = (q1 << (1 as u64)) + (1 as u64);
      r1 = (r1 << (1 as u64)) - nc;
    } else {
      q1 = q1 << (1 as u64);
      r1 = r1 << (1 as u64);
    }
    if (r2 + (1 as u64) >= d64 - r2) {
      if (q2 >= (0x7fffffff as u64)) addF = 1;
      q2 = (q2 << (1 as u64)) + (1 as u64);
      r2 = (r2 << (1 as u64)) + (1 as u64) - d64;
    } else {
      if (q2 >= (0x80000000 as u64)) addF = 1;
      q2 = q2 << (1 as u64);
      r2 = (r2 << (1 as u64)) + (1 as u64);
    }
    delta = d64 - (1 as u64) - r2;
    if (p >= 64 || (q1 > delta || (q1 == delta && r1 != (0 as u64)))) break;
  }
  gMagVal = (q2 + (1 as u64)) & (0xffffffff as u64);
  gMagShift = p - 32;
  gMagAdd = addF;
}

export function calcMagicU64(d: u64): void {
  let maxU64: u64 = (0 as u64) - (1 as u64);
  let two63: u64 = (1 as u64) << (63 as u64);
  let two63m1: u64 = two63 - (1 as u64);
  let nc: u64 = maxU64 - (((0 as u64) - d) % d);
  let p: i32 = 63;
  let q1: u64 = two63 / nc;
  let r1: u64 = two63 - q1 * nc;
  let q2: u64 = two63m1 / d;
  let r2: u64 = two63m1 - q2 * d;
  let addF: i32 = 0;
  let q1Ovf: bool = false;
  let delta: u64 = 0 as u64;
  while (true) {
    p += 1;
    if (r1 >= nc - r1) {
      if (q1 >= two63) q1Ovf = true;
      q1 = (q1 << (1 as u64)) + (1 as u64);
      r1 = r1 - (nc - r1);
    } else {
      if (q1 >= two63) q1Ovf = true;
      q1 = q1 << (1 as u64);
      r1 = r1 << (1 as u64);
    }
    if (r2 >= (d - (1 as u64)) - r2) {
      if (q2 >= two63m1) addF = 1;
      q2 = (q2 << (1 as u64)) + (1 as u64);
      r2 = r2 - ((d - (1 as u64)) - r2);
    } else {
      if (q2 >= two63) addF = 1;
      q2 = q2 << (1 as u64);
      r2 = (r2 << (1 as u64)) + (1 as u64);
    }
    delta = d - (1 as u64) - r2;
    if (p >= 128 || q1Ovf || q1 > delta || (q1 == delta && r1 != (0 as u64))) break;
  }
  gMagVal = q2 + (1 as u64);
  gMagShift = p - 64;
  gMagAdd = addF;
}

export function calcMagicS32(d: i32): void {
  let d64: i64 = d as i64;
  let ad: u64 = ((0 as i64) - d64) as u64 if d < 0 else (d64 as u64);
  let two31: u64 = (1 as u64) << (31 as u64);
  let t: u64 = two31 + ((1 as u64) if d < 0 else (0 as u64));
  let anc: u64 = t - (1 as u64) - (t % ad);
  let p: i32 = 31;
  let q1: u64 = two31 / anc;
  let r1: u64 = two31 - q1 * anc;
  let q2: u64 = two31 / ad;
  let r2: u64 = two31 - q2 * ad;
  let delta: u64 = 0 as u64;
  while (true) {
    p += 1;
    q1 = q1 << (1 as u64);
    r1 = r1 << (1 as u64);
    if (r1 >= anc) { q1 = q1 + (1 as u64); r1 = r1 - anc; }
    q2 = q2 << (1 as u64);
    r2 = r2 << (1 as u64);
    if (r2 >= ad) { q2 = q2 + (1 as u64); r2 = r2 - ad; }
    delta = ad - r2;
    if (p >= 64 || q1 > delta || (q1 == delta && r1 != (0 as u64))) break;
  }
  let m: u64 = q2 + (1 as u64);
  if (d < 0) m = (0 as u64) - m;
  gMagVal = m & (0xffffffff as u64);
  gMagShift = p - 32;
  gMagAdd = 0;
}

export function calcMagicS64(d: i64): void {
  let ad: u64 = ((0 as i64) - d) as u64 if d < (0 as i64) else (d as u64);
  let two63: u64 = (1 as u64) << (63 as u64);
  let t: u64 = two63 + ((1 as u64) if d < (0 as i64) else (0 as u64));
  let anc: u64 = t - (1 as u64) - (t % ad);
  let p: i32 = 63;
  let q1: u64 = two63 / anc;
  let r1: u64 = two63 - q1 * anc;
  let q2: u64 = two63 / ad;
  let r2: u64 = two63 - q2 * ad;
  let delta: u64 = 0 as u64;
  while (true) {
    p += 1;
    q1 = q1 << (1 as u64);
    r1 = r1 << (1 as u64);
    if (r1 >= anc) { q1 = q1 + (1 as u64); r1 = r1 - anc; }
    q2 = q2 << (1 as u64);
    r2 = r2 << (1 as u64);
    if (r2 >= ad) { q2 = q2 + (1 as u64); r2 = r2 - ad; }
    delta = ad - r2;
    if (p >= 128 || q1 > delta || (q1 == delta && r1 != (0 as u64))) break;
  }
  let m: u64 = q2 + (1 as u64);
  if (d < (0 as i64)) m = (0 as u64) - m;
  gMagVal = m;
  gMagShift = p - 64;
  gMagAdd = 0;
}

// Wave 4A: Split loop-invariant live values crossing an outside-loop call at the preheader
// of call-free inner loops. The inner copy has no call clobbers and receives a caller-saved GPR.
export function mirSplitCallFreeLoopRanges(mod: MirModule, fn: MirFunc): i32 {
  let bc = fn.blkCount;
  let vc = fn.valCount;
  if (bc < 3 || vc <= 0) return 0;
  let anyCall = false;
  unsafe {
    for (let bi = 0; bi < bc && !anyCall; bi += 1) {
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        if (op == MIR_OP_CALL || op == MIR_OP_CALL_INDIRECT) { anyCall = true; break; }
        ii = fn.instNext[ii];
      }
    }
  }
  if (!anyCall) return 0;

  mirAnalyzeFunc(fn);
  let splits = 0;
  unsafe {
    let blkHasCall = alloc((bc as usize)) as u8*;
    let inLoop = alloc((bc as usize)) as u8*;
    let visited = alloc((bc as usize)) as u8*;
    let queue = alloc(((bc + 4) as usize) * 4) as i32*;
    let candUsed = alloc((vc as usize)) as u8*;
    let valCopy = alloc(((vc + 4) as usize) * 4) as i32*;

    for (let bi = 0; bi < bc; bi += 1) {
      blkHasCall[bi] = 0u8;
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        if (
          op == MIR_OP_CALL || op == MIR_OP_CALL_INDIRECT ||
          op == MIR_OP_MEM_COPY || op == MIR_OP_MEM_FILL ||
          op == MIR_OP_MEM_GROW || op == MIR_OP_MEM_ZEROIZE ||
          (op == MIR_OP_BUILTIN && (
            fn.instExtra[ii] == BUILTIN_CALL_INDIRECT1 ||
            fn.instExtra[ii] == BUILTIN_CALL_INDIRECT_RANGE ||
            fn.instExtra[ii] == BUILTIN_STACK_ALLOC ||
            fn.instExtra[ii] == BUILTIN_SYSCALL ||
            fn.instExtra[ii] == BUILTIN_INLINE_ASM ||
            fn.instExtra[ii] == BUILTIN_SETJMP ||
            fn.instExtra[ii] == BUILTIN_LONGJMP
          ))
        ) {
          blkHasCall[bi] = 1u8;
          break;
        }
        ii = fn.instNext[ii];
      }
    }

    for (let h = 0; h < bc; h += 1) {
      if (fn.rpoPos[h] < 0) continue;
      let hDepth = fn.blkLoopDepth[h];
      if (hDepth <= 0) continue;
      let hReg = fn.blkRegionId[h];
      // Require unique preheader jumping unconditionally to `h`.
      let pre = -1;
      let preCnt = 0;
      let ps = fn.blkPredStart[h];
      let pc = fn.blkPredCount[h];
      for (let pi = 0; pi < pc; pi += 1) {
        let p = fn.preds[ps + pi];
        if (!mirDominates(fn, h, p)) {
          pre = p;
          preCnt += 1;
        }
      }
      if (preCnt != 1 || pre < 0 || fn.blkTermOp[pre] != TERM_JMP || fn.blkSucc0[pre] != h) continue;
      if (fn.blkRegionId[pre] != hReg) continue;

      // Collect loop blocks and ensure loop is completely call-free.
      let loopCall = false;
      for (let b = 0; b < bc; b += 1) {
        if (fn.rpoPos[b] >= 0 && fn.blkLoopDepth[b] >= hDepth && mirDominates(fn, h, b)) {
          inLoop[b] = 1u8;
          if (blkHasCall[b] != 0u8) loopCall = true;
        } else {
          inLoop[b] = 0u8;
        }
      }
      if (loopCall) continue;

      // Mark values used inside this loop.
      for (let v = 0; v < vc; v += 1) { candUsed[v] = 0u8; valCopy[v] = -1; }
      for (let b = 0; b < bc; b += 1) {
        if (inLoop[b] == 0u8) continue;
        let ii = fn.blkFirstInst[b];
        while (ii >= 0) {
          let ac = fn.instArgCount[ii] as i32;
          let ast = fn.instArgStart[ii];
          for (let k = 0; k < ac; k += 1) {
            let av = fn.argPool[ast + k];
            if (av >= 0 && av < vc) candUsed[av] = 1u8;
          }
          ii = fn.instNext[ii];
        }
        let top = fn.blkTermOp[b];
        if (top == TERM_BR || top == TERM_SWITCH) {
          let cv = fn.blkCondVal[b];
          if (cv >= 0 && cv < vc) candUsed[cv] = 1u8;
        } else if (top == TERM_RET) {
          let rv = fn.blkRetVal[b];
          if (rv >= 0 && rv < vc) candUsed[rv] = 1u8;
        }
        let a0s = fn.blkArg0Start[b];
        for (let k = 0; k < fn.blkArg0Count[b]; k += 1) {
          let av = fn.argPool[a0s + k];
          if (av >= 0 && av < vc) candUsed[av] = 1u8;
        }
        let a1s = fn.blkArg1Start[b];
        for (let k = 0; k < fn.blkArg1Count[b]; k += 1) {
          let av = fn.argPool[a1s + k];
          if (av >= 0 && av < vc) candUsed[av] = 1u8;
        }
      }

      // Select up to 6 loop-invariant values that cross an outside-loop call.
      let bld = new MirBuilder(mod, fn);
      let loopSplits = 0;
      for (let v = 0; v < vc && loopSplits < 6; v += 1) {
        if (candUsed[v] == 0u8) continue;
        let ty = fn.valTy[v];
        if (x64IsVoid(mod, ty)) continue;
        let defB = fn.valDefBlock[v];
        let di = fn.valDefInst[v];
        if (defB < 0 || defB >= bc || inLoop[defB] != 0u8) continue;
        if (!mirDominates(fn, defB, pre)) continue;
        if (di >= 0) {
          let dop = fn.instOp[di] as i32;
          if (dop == MIR_OP_CONST_INT || dop == MIR_OP_CONST_FLOAT || dop == MIR_OP_CONST_BOOL ||
              dop == MIR_OP_CONST_NULL || dop == MIR_OP_STACK_SLOT || dop == MIR_OP_STR_ADDR ||
              dop == MIR_OP_FN_ADDR) continue;
        }
        // Check whether a call can execute between v's def and `pre`.
        let crossesCall = false;
        if (di >= 0 && defB == pre) {
          let cur = fn.instNext[di];
          while (cur >= 0) {
            let op = fn.instOp[cur] as i32;
            if (op == MIR_OP_CALL || op == MIR_OP_CALL_INDIRECT) { crossesCall = true; break; }
            cur = fn.instNext[cur];
          }
        } else if (defB != pre) {
          if (blkHasCall[pre] != 0u8) {
            crossesCall = true;
          } else {
            for (let b = 0; b < bc; b += 1) visited[b] = 0u8;
            let qh = 0;
            let qt = 0;
            visited[pre] = 1u8;
            queue[qt] = pre;
            qt += 1;
            while (qh < qt && !crossesCall) {
              let curB = queue[qh];
              qh += 1;
              let cps = fn.blkPredStart[curB];
              let cpc = fn.blkPredCount[curB];
              for (let pi = 0; pi < cpc; pi += 1) {
                let pb = fn.preds[cps + pi];
                if (pb == defB) {
                  if (di < 0 && blkHasCall[defB] != 0u8) {
                    crossesCall = true;
                  } else if (di >= 0) {
                    let cur = fn.instNext[di];
                    while (cur >= 0) {
                      let op = fn.instOp[cur] as i32;
                      if (op == MIR_OP_CALL || op == MIR_OP_CALL_INDIRECT) { crossesCall = true; break; }
                      cur = fn.instNext[cur];
                    }
                  }
                  continue;
                }
                if (inLoop[pb] != 0u8 || visited[pb] != 0u8) continue;
                if (blkHasCall[pb] != 0u8) { crossesCall = true; break; }
                visited[pb] = 1u8;
                queue[qt] = pb;
                qt += 1;
              }
            }
          }
        }
        if (!crossesCall) continue;
        bld.positionAtBlock(pre);
        let nv = bld.appendInst1(MIR_OP_COPY, ty, fn.getValFlags(v), 0, 0 as i64, 0, v);
        valCopy[v] = nv;
        loopSplits += 1;
        splits += 1;
      }

      if (loopSplits > 0) {
        for (let b = 0; b < bc; b += 1) {
          if (inLoop[b] == 0u8) continue;
          let ii = fn.blkFirstInst[b];
          while (ii >= 0) {
            let ac = fn.instArgCount[ii] as i32;
            let ast = fn.instArgStart[ii];
            for (let k = 0; k < ac; k += 1) {
              let av = fn.argPool[ast + k];
              if (av >= 0 && av < vc && valCopy[av] >= 0) fn.argPool[ast + k] = valCopy[av];
            }
            ii = fn.instNext[ii];
          }
          let top = fn.blkTermOp[b];
          if (top == TERM_BR || top == TERM_SWITCH) {
            let cv = fn.blkCondVal[b];
            if (cv >= 0 && cv < vc && valCopy[cv] >= 0) fn.blkCondVal[b] = valCopy[cv];
          } else if (top == TERM_RET) {
            let rv = fn.blkRetVal[b];
            if (rv >= 0 && rv < vc && valCopy[rv] >= 0) fn.blkRetVal[b] = valCopy[rv];
          }
          let a0s = fn.blkArg0Start[b];
          for (let k = 0; k < fn.blkArg0Count[b]; k += 1) {
            let av = fn.argPool[a0s + k];
            if (av >= 0 && av < vc && valCopy[av] >= 0) fn.argPool[a0s + k] = valCopy[av];
          }
          let a1s = fn.blkArg1Start[b];
          for (let k = 0; k < fn.blkArg1Count[b]; k += 1) {
            let av = fn.argPool[a1s + k];
            if (av >= 0 && av < vc && valCopy[av] >= 0) fn.argPool[a1s + k] = valCopy[av];
          }
        }
      }
    }
  }
  if (splits > 0) mirAnalyzeFunc(fn);
  return splits;
}

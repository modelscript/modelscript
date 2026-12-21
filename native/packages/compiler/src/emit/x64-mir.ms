// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct Canonical SoA Structured SSA MIR -> Native Linux x86-64 Machine Code emitter.
// Supports BOTH:
//   - emitElfX64(mod, outPath): Standalone static Linux x86-64 executable (ET_EXEC, zero linker/libc)
//   - emitObjX64(mod, outPath): Relocatable System V AMD64 ELF64 object file (ET_REL, linkable via clang/ld)
//
// Stage-0 compatible (zero generics, zero closures, explicit imports).
//
// Memory & ABI Model:
//   - Unified linear memory `__ms_mem` (16 MiB+ in .bss, zero bytes on disk) cached in callee-saved R15
//     inside functions that touch memory. Pointers are 32-bit offsets (exact parity with WASM-MIR / C23-MIR).
//   - Function pointers (`MIR_OP_FN_ADDR`) are `f.id` indices into `__ms_fn_table[]` in .data
//     (absolute virtual addresses in ET_EXEC, R_X86_64_64 relocations in ET_REL).
//   - Direct and indirect calls follow System V AMD64 ABI (`rdi,rsi,rdx,rcx,r8,r9` + stack, `xmm0-xmm7`,
//     return in `rax`/`xmm0`, 16-byte stack alignment at every `call`).
//   - Runtime symbols (`__ms_mem`, `__ms_init`, `__ms_sp`, etc.) are STB_LOCAL in ET_REL to avoid collisions.
//   - Exported MIR functions are emitted as STB_GLOBAL with their exact symbol names in ET_REL.
//
// Supported MIR core:
//   - Constants: CONST_INT, CONST_FLOAT, CONST_BOOL, CONST_NULL, STR_ADDR, FN_ADDR
//   - Dataflow: COPY, SELECT, SELECT_CT, NOP, PROVED_GUARD, GHOST_ASSERT, LINEAR_MAKE, LINEAR_CONSUME
//   - Int ALU: ADD, SUB, MUL (incl. OVF_TRAP -> jo ud2), SDIV, UDIV, SREM, UREM (div0/INT_MIN guards),
//              AND, OR, XOR, SHL, ASHR, LSHR, NEG, BITNOT, LNOT
//   - Float SSE2: FADD, FSUB, FMUL, FDIV, FREM, FMA, FNEG (f32 & f64)
//   - Comparisons: ICMP (all 10 CCs), FCMP (NaN-safe ucomisd/ucomiss for all CCs)
//   - Casts: BITCAST, SEXT, ZEXT, TRUNC, SITOFP, UITOFP, FPTOSI, FPTOUI, FPEXT, FPTRUNC, PTRTOINT, INTTOPTR
//   - Memory: STACK_SLOT (with scalar frame promotion + shadow stack + bump heap), STACK_LOAD, STACK_STORE,
//             LOAD, STORE, FIELD_ADDR, INDEX_ADDR, GLOBAL_LOAD, GLOBAL_STORE, GLOBAL_ADDR,
//             MEM_COPY (overlap-safe), MEM_FILL, MEM_ZEROIZE, MEM_GROW
//   - Control flow: TERM_JMP, TERM_BR, TERM_SWITCH, TERM_RET, TERM_UNREACHABLE (with parallel-copy edge args)
//   - Calls: CALL (direct + LINK_IMPORT extern), CALL_INDIRECT (bounds-checked __ms_fn_table dispatch)
//   - Atomics: ATOMIC_LOAD, ATOMIC_STORE, ATOMIC_RMW (ADD/SUB/AND/OR/XOR/XCHG/MIN/MAX), ATOMIC_CAS, FENCE
//   - Scalar builtins: F32/F64 SQRT/ABS/MIN/MAX/COPYSIGN/FLOOR/CEIL/TRUNC/NEAREST,
//                      MIR_SP_SAVE/RESTORE, STACK_ALLOC, TRAP, IO_BARRIER, CALL_INDIRECT1/RANGE,
//                      CT_DECLASSIFY_I32, TARGET_MODE, SYSCALL (Linux x86-64 in ET_EXEC), STATIC_ASSERT
//
// Deferred exotic ops (fail loudly with stderr diagnostic + non-zero return rather than silent miscompile):
//   - MIR_OP_VEC_OP (128-bit SIMD)
//   - MIR_OP_SUBGROUP_OP, MIR_OP_BARRIER, MIR_OP_ND_LOAD, MIR_OP_ND_STORE
//   - MIR_OP_GC_NEW, MIR_OP_GC_GET, MIR_OP_GC_SET
//   - MIR_OP_DIALECT_OP
//   - Privileged baremetal / threading builtins (CLI/STI/HLT/IN*/OUT*/CR3/RDMSR/INVLPG/THREAD_SPAWN/JOIN/WAIT*)
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { writeFile } from "@modelscript/std/sys/bootstrap/fs";
import { printError } from "@modelscript/std/sys/bootstrap/io";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { MirFunc, MirModule } from "../ir/mir";
import { bitsToF64 } from "../ir/mir-builder";
import {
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
  BUILTIN_CT_DECLASSIFY_I32,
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
  BUILTIN_IO_BARRIER,
  BUILTIN_MIR_SP_RESTORE,
  BUILTIN_MIR_SP_SAVE,
  BUILTIN_SIMD_LOAD128,
  BUILTIN_SIMD_STORE128,
  BUILTIN_STACK_ALLOC,
  BUILTIN_STATIC_ASSERT,
  BUILTIN_SYSCALL,
  BUILTIN_TARGET_MODE,
  BUILTIN_THREAD_ID,
  BUILTIN_THREAD_JOIN,
  BUILTIN_THREAD_SPAWN,
  BUILTIN_THREAD_YIELD,
  BUILTIN_TRAP,
  BUILTIN_V128_AND,
  BUILTIN_V128_NOT,
  BUILTIN_V128_OR,
  BUILTIN_V128_XOR,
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
  instIsVolatile,
  instOvfMode,
  LINK_EXPORT,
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
  MIR_OP_FREM,
  MIR_OP_FSUB,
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
  MIR_OP_ND_LOAD,
  MIR_OP_ND_STORE,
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
  MIR_OP_VEC_OP,
  MIR_OP_XOR,
  MIR_TY_BOOL,
  MIR_TY_F32,
  MIR_TY_F64,
  MIR_TY_INT,
  MIR_TY_PTR,
  MIR_TY_STRUCT,
  MIR_TY_VEC,
  MIR_TY_VOID,
  mirOpName,
  OVF_TRAP,
  REG_SEQ,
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
  TY_MIR_I8X16,
  TY_MIR_U32X4,
  TY_MIR_V128,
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
  VEC_SPLAT,
  VEC_STORE_128,
  VEC_STORE_256,
  VEC_SUB,
  VEC_XOR,
} from "../ir/mir-types";
import {
  buildElf64Exe,
  ELF_SEC_BSS,
  ELF_SEC_DATA,
  ELF_SEC_RODATA,
  ELF_SEC_TEXT,
  Elf64ExeLayout,
  Elf64ObjBuilder,
  SHN_UNDEF,
  STB_GLOBAL,
  STB_LOCAL,
  STT_FUNC,
  STT_OBJECT,
  STT_SECTION,
} from "./elf64";
import {
  R_X86_64_64,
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
  X64_CC_NP,
  X64_CC_O,
  X64_CC_P,
  X64_CC_S,
  X64_R10,
  X64_R11,
  X64_R12,
  X64_R13,
  X64_R14,
  X64_R15,
  X64_R8,
  X64_R9,
  X64_RAX,
  X64_RBP,
  X64_RBX,
  X64_RCX,
  X64_RDI,
  X64_RDX,
  X64_RSI,
  X64_RSP,
  X64_XMM0,
  X64_XMM1,
  X64_XMM13,
  X64_XMM14,
  X64_XMM15,
  X64_XMM2,
  X64_XMM3,
  X64_XMM4,
  X64_XMM5,
  X64_XMM6,
  X64_XMM7,
  X64Encoder,
} from "./x64-enc";
import {
  LOC_GPR,
  LOC_NONE,
  LOC_STACK,
  LOC_XMM,
  mirTypeIsFloat,
  mirTypeIsVec,
  mirTypeIsVec256,
  x64AllocateFunc,
  x64EmitEpilogueRestores,
  x64EmitPrologueSaves,
  X64FuncAlloc,
  X64ParCopy,
} from "./x64-regalloc";

const DEFAULT_INIT_MEM_SIZE: i64 = (4 * 1024 * 1024) as i64; // 4 MiB initial RW commit (64 WASM pages)
const RESERVE_MEM_PRIMARY: i64 = 0x80000000 as i64;          // 2 GiB PROT_NONE reserve (32768 WASM pages)
const RESERVE_MEM_FALLBACK: i64 = 0x10000000 as i64;         // 256 MiB fallback reserve (4096 WASM pages)
const WASM_PAGE_SIZE: i64 = 65536 as i64;
const DEFAULT_STACK_SPAN: i32 = 262144; // 256 KiB shadow stack
const MAX_THREADS: i32 = 64;
const THREAD_SLOT_SIZE: i32 = 32; // [osTid:i32, joinFutex:i32, active:i32, pad:i32, stackBase:i64, pad2:i64]
const THREAD_STACK_SIZE: i64 = 1048576 as i64; // 1 MiB per spawned thread

// Linux x86-64 syscall numbers
const SYS_WRITE: i32 = 1;
const SYS_MMAP: i32 = 9;
const SYS_MPROTECT: i32 = 10;
const SYS_MUNMAP: i32 = 11;
const SYS_CLONE: i32 = 56;
const SYS_EXIT: i32 = 60;
const SYS_GETTID: i32 = 186;
const SYS_FUTEX: i32 = 202;
const SYS_EXIT_GROUP: i32 = 231;

// Linux mmap / clone / futex flags
const PROT_NONE: i32 = 0;
const PROT_RW: i32 = 3; // PROT_READ | PROT_WRITE
const MAP_PRIV_ANON_NORESERVE: i32 = 0x4022; // MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE
const CLONE_THREAD_FLAGS: i32 = 0x01310f00;  // VM|FS|FILES|SIGHAND|THREAD|PARENT_SETTID|CHILD_CLEARTID|CHILD_SETTID
const FUTEX_WAIT: i32 = 0;
const FUTEX_WAKE: i32 = 1;

// ─── Type Helpers ────────────────────────────────────────────────────────────
function x64IsVoid(mod: MirModule, ty: i32): bool {
  if (ty == TY_MIR_VOID || ty < 0 || ty >= mod.tyCount) return true;
  return mod.tyKind[ty] == MIR_TY_VOID;
}

function x64IsF32(mod: MirModule, ty: i32): bool {
  return ty >= 0 && ty < mod.tyCount && mod.tyKind[ty] == MIR_TY_F32;
}

function x64IsF64(mod: MirModule, ty: i32): bool {
  return ty >= 0 && ty < mod.tyCount && mod.tyKind[ty] == MIR_TY_F64;
}

function x64IsVec(mod: MirModule, ty: i32): bool {
  return mirTypeIsVec(mod, ty);
}

function x64IsXmmVal(mod: MirModule, ty: i32): bool {
  return mirTypeIsFloat(mod, ty) || mirTypeIsVec(mod, ty);
}

function x64IsI64(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  let k = mod.tyKind[ty];
  return (k == MIR_TY_INT && mod.tyBits[ty] == 64);
}

function x64IsSigned(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  return mod.tyKind[ty] == MIR_TY_INT && mod.tyLenOrRank[ty] != 0;
}

function x64ByteSize(mod: MirModule, ty: i32): i32 {
  if (ty == TY_MIR_F32X8 || ty == TY_MIR_F64X4 || ty == TY_MIR_I32X8) return 32;
  if (
    ty == TY_MIR_V128 || ty == TY_MIR_F32X4 || ty == TY_MIR_F64X2 || ty == TY_MIR_I32X4 ||
    ty == TY_MIR_I8X16 || ty == TY_MIR_I16X8 || ty == TY_MIR_I64X2 || ty == TY_MIR_U32X4
  ) return 16;
  if (ty < 0 || ty >= mod.tyCount) return 4;
  let k = mod.tyKind[ty];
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
  }
  return 8;
}

function x64MirCcToInt(cc: i32): i32 {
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

function abiIntArgReg(idx: i32): i32 {
  switch (idx) {
    case 0: return X64_RDI;
    case 1: return X64_RSI;
    case 2: return X64_RDX;
    case 3: return X64_RCX;
    case 4: return X64_R8;
    default: return X64_R9;
  }
}

function abiXmmArgReg(idx: i32): i32 {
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

function x64DiagMsg(msg: u8*): void {
  let b = new ByteBuffer(128);
  b.writeString("x64-mir: " as u8*);
  b.writeString(msg);
  b.writeByte(10);
  printError(b.data as usize, b.len as usize);
}

function x64DiagOp(prefix: u8*, op: i32): void {
  let b = new ByteBuffer(128);
  b.writeString("x64-mir: " as u8*);
  b.writeString(prefix);
  b.writeString(mirOpName(op));
  b.writeString(" (opcode " as u8*);
  b.writeDecimalI32(op);
  b.writeString(")\n" as u8*);
  printError(b.data as usize, b.len as usize);
}

function x64DiagBuiltin(bid: i32): void {
  let b = new ByteBuffer(128);
  b.writeString("x64-mir: unsupported builtin id " as u8*);
  b.writeDecimalI32(bid);
  b.writeByte(10);
  printError(b.data as usize, b.len as usize);
}

function x64BytesStartsWith(ptr: usize, len: i32, pfxPtr: usize, pfxLen: i32): bool {
  if (len < pfxLen || ptr == 0) return false;
  return bytesSliceEqual(ptr, pfxLen as usize, pfxPtr, pfxLen as usize);
}

function x64BytesContains(ptr: usize, len: i32, needlePtr: usize, needleLen: i32): bool {
  if (needleLen <= 0 || len < needleLen || ptr == 0) return false;
  let lim = len - needleLen;
  for (let i = 0; i <= lim; i += 1) {
    if (bytesSliceEqual(ptr + (i as usize), needleLen as usize, needlePtr, needleLen as usize)) return true;
  }
  return false;
}

// ─── Virtual Symbol Table ────────────────────────────────────────────────────
// Maps internal integer sym IDs to section/offset (for ET_EXEC) or ELF symbol IDs (for ET_REL).
const VSYM_TEXT: i32 = 1;
const VSYM_RODATA: i32 = 2;
const VSYM_DATA: i32 = 3;
const VSYM_BSS: i32 = 4;
const VSYM_UNDEF: i32 = 5;

class X64MirEmitter {
  mod: MirModule;
  isExe: bool;
  enc: X64Encoder;
  rodata: ByteBuffer;
  data: ByteBuffer;
  bssSize: i64;
  errorCode: i32;

  // Virtual symbols
  vsSec: i32*;
  vsOff: i64*;
  vsSize: i64*;
  vsBind: u8*;
  vsType: u8*;
  vsNamePtr: usize*;
  vsNameLen: i32*;
  vsCount: i32;
  vsCap: i32;

  // Well-known runtime symbol IDs
  symMemBase: i32;
  symMemMaxPages: i32;
  symRoInit: i32;
  symFnTable: i32;
  symThreadTbl: i32;
  symInited: i32;
  symMemPages: i32;
  symSp: i32;
  symSpLimit: i32;
  symBump: i32;
  symInitFn: i32;
  symTrapStub: i32;
  symCallInd1: i32;
  symCallIndRange: i32;
  symThreadEntry: i32;
  symGetSpPtr: i32;
  symGlobal: i32*;
  symFunc: i32*;
  fnLbl: i32*;
  fnTextOff: i32*;
  fnTextEnd: i32*;
  fnHasRetSlot: u8*;
  fnTableLen: i32;

  // Layout parameters
  roInitLen: i32;
  stackBase: i32;
  stackLimit: i32;
  bumpStart: i32;
  initMemPages: i32;
  maxMemPages: i32;
  fnTableDataOff: i64;
  usesThreads: bool;

  // Current function shadow stack state
  curUsesShadow: bool;
  curSavedSpOff: i32;

  // Per-function labels
  trapLbl: i32;
  initFnLbl: i32;
  callInd1Lbl: i32;
  callIndRangeLbl: i32;
  threadEntryLbl: i32;
  getSpPtrLbl: i32;

  // Reusable parallel copy helper
  pc: X64ParCopy;

  constructor(mod: MirModule, isExe: bool) {
    this.mod = mod;
    this.isExe = isExe;
    this.enc = new X64Encoder(4096);
    this.rodata = new ByteBuffer(1024);
    this.data = new ByteBuffer(1024);
    this.bssSize = 0 as i64;
    this.errorCode = 0;

    let fnCnt = mod.fnCount;
    let globCnt = mod.globalCount;
    let vCap = fnCnt + globCnt + 32;
    this.vsCap = vCap;
    this.vsCount = 0;
    this.vsSec = alloc((vCap as usize) * 4) as i32*;
    this.vsOff = alloc((vCap as usize) * 8) as i64*;
    this.vsSize = alloc((vCap as usize) * 8) as i64*;
    this.vsBind = alloc(vCap as usize) as u8*;
    this.vsType = alloc(vCap as usize) as u8*;
    this.vsNamePtr = alloc((vCap as usize) * sizeof(usize)) as usize*;
    this.vsNameLen = alloc((vCap as usize) * 4) as i32*;

    this.symGlobal = alloc(((globCnt + 1) as usize) * 4) as i32*;
    this.symFunc = alloc(((fnCnt + 1) as usize) * 4) as i32*;
    this.fnLbl = alloc(((fnCnt + 1) as usize) * 4) as i32*;
    this.fnTextOff = alloc(((fnCnt + 1) as usize) * 4) as i32*;
    this.fnTextEnd = alloc(((fnCnt + 1) as usize) * 4) as i32*;
    this.fnHasRetSlot = alloc((fnCnt + 1) as usize) as u8*;

    this.symMemBase = -1;
    this.symMemMaxPages = -1;
    this.symRoInit = -1;
    this.symFnTable = -1;
    this.symThreadTbl = -1;
    this.symInited = -1;
    this.symMemPages = -1;
    this.symSp = -1;
    this.symSpLimit = -1;
    this.symBump = -1;
    this.symInitFn = -1;
    this.symTrapStub = -1;
    this.symCallInd1 = -1;
    this.symCallIndRange = -1;
    this.symThreadEntry = -1;
    this.symGetSpPtr = -1;
    this.fnTableLen = 1;
    this.roInitLen = 0;
    this.stackBase = 65536;
    this.stackLimit = 65536 + DEFAULT_STACK_SPAN;
    this.bumpStart = 65536 + DEFAULT_STACK_SPAN;
    this.initMemPages = 64;
    this.maxMemPages = 32768;
    this.fnTableDataOff = 0 as i64;
    this.usesThreads = false;
    this.curUsesShadow = false;
    this.curSavedSpOff = 0;
    this.trapLbl = this.enc.newLabel();
    this.initFnLbl = this.enc.newLabel();
    this.callInd1Lbl = this.enc.newLabel();
    this.callIndRangeLbl = this.enc.newLabel();
    this.threadEntryLbl = this.enc.newLabel();
    this.getSpPtrLbl = this.enc.newLabel();
    this.pc = new X64ParCopy(16);
  }

  private addVSym(sec: i32, off: i64, sz: i64, bind: i32, ty: i32, namePtr: usize, nameLen: i32): i32 {
    let id = this.vsCount;
    this.vsSec[id] = sec;
    this.vsOff[id] = off;
    this.vsSize[id] = sz;
    this.vsBind[id] = bind as u8;
    this.vsType[id] = ty as u8;
    this.vsNamePtr[id] = namePtr;
    this.vsNameLen[id] = nameLen;
    this.vsCount = id + 1;
    return id;
  }

  private addCSym(sec: i32, off: i64, sz: i64, bind: i32, ty: i32, cstr: u8*): i32 {
    let n = 0;
    if ((cstr as usize) != 0) {
      while (cstr[n] != 0u8) n += 1;
    }
    return this.addVSym(sec, off, sz, bind, ty, cstr as usize, n);
  }

  private fail(msg: u8*): void {
    if (this.errorCode == 0) {
      this.errorCode = -1;
      x64DiagMsg(msg);
    }
  }

  private failOp(op: i32): void {
    if (this.errorCode == 0) {
      this.errorCode = -1;
      x64DiagOp("unsupported opcode ", op);
    }
  }

  private failBuiltin(bid: i32): void {
    if (this.errorCode == 0) {
      this.errorCode = -1;
      x64DiagBuiltin(bid);
    }
  }

  private padData(align: isize): void {
    let mask = align - 1;
    while ((this.data.len & mask) != 0) this.data.writeByte(0);
  }

  private padRodata(align: isize): void {
    let mask = align - 1;
    while ((this.rodata.len & mask) != 0) this.rodata.writeByte(0);
  }

  private setupLayoutAndSymbols(): void {
    let mod = this.mod;

    // Compute initial rodata length covering mod.dataLen and every string + NUL
    let roLen = mod.dataLen;
    for (let i = 0; i < mod.strCount; i += 1) {
      let end = mod.strOffset[i] + mod.strLen[i] + 1;
      if (end > roLen) roLen = end;
    }
    if (roLen < 0) roLen = 0;
    this.roInitLen = roLen;

    this.stackBase = (roLen + 15) & ~15;
    if (this.stackBase < 65536) this.stackBase = 65536;
    this.stackLimit = this.stackBase + DEFAULT_STACK_SPAN;
    this.bumpStart = this.stackLimit;
    let initBytes = DEFAULT_INIT_MEM_SIZE;
    let minNeeded = ((this.bumpStart + 1024 * 1024) as i64);
    if (minNeeded > initBytes) {
      let pages = (minNeeded + WASM_PAGE_SIZE - (1 as i64)) / WASM_PAGE_SIZE;
      initBytes = pages * WASM_PAGE_SIZE;
    }
    this.initMemPages = (initBytes / WASM_PAGE_SIZE) as i32;
    this.maxMemPages = (RESERVE_MEM_PRIMARY / WASM_PAGE_SIZE) as i32;

    // Populate .rodata initial bytes
    this.symRoInit = this.addCSym(VSYM_RODATA, 0 as i64, roLen as i64, STB_LOCAL, STT_OBJECT, "__ms_ro_init" as u8*);
    if (roLen > 0) {
      this.rodata.ensure(roLen as isize);
      for (let i = 0; i < roLen; i += 1) this.rodata.writeByte(0);
      for (let si = 0; si < mod.strCount; si += 1) {
        let off = mod.strOffset[si];
        let slen = mod.strLen[si];
        if (slen > 0 && mod.strPtr[si] != 0) {
          copyBytes((this.rodata.data as usize) + (off as usize), mod.strPtr[si], slen as usize);
        }
        this.rodata.data[off + slen] = 0u8;
      }
    }
    this.padRodata(16);

    // Check if module uses thread spawning/joining (needs per-thread shadow stack & slot table)
    this.usesThreads = false;
    for (let i = 0; i < mod.fnCount; i += 1) {
      let f = mod.getFunc(i);
      for (let bi = 0; bi < f.blkCount; bi += 1) {
        let ii = f.blkFirstInst[bi];
        while (ii >= 0) {
          if ((f.instOp[ii] as i32) == MIR_OP_BUILTIN) {
            let bid = f.instExtra[ii];
            if (bid == BUILTIN_THREAD_SPAWN || bid == BUILTIN_THREAD_JOIN) {
              this.usesThreads = true;
            }
          }
          ii = f.instNext[ii];
        }
      }
    }

    // .bss: optional thread slot table (64 * 32 = 2048 bytes, zeroed)
    if (this.usesThreads) {
      let tblBytes = (MAX_THREADS * THREAD_SLOT_SIZE) as i64;
      this.symThreadTbl = this.addCSym(VSYM_BSS, 0 as i64, tblBytes, STB_LOCAL, STT_OBJECT, "__ms_threads" as u8*);
      this.bssSize = tblBytes;
    } else {
      this.bssSize = 0 as i64;
    }

    // Function table length
    let maxFnId = 0;
    for (let i = 0; i < mod.fnCount; i += 1) {
      let f = mod.getFunc(i);
      if (f.id + 1 > maxFnId) maxFnId = f.id + 1;
    }
    if (maxFnId < 1) maxFnId = 1;
    this.fnTableLen = maxFnId;

    // .data: __ms_fn_table (8 bytes per entry, zeroed for now)
    this.padData(8);
    this.fnTableDataOff = this.data.len as i64;
    this.symFnTable = this.addCSym(
      VSYM_DATA,
      this.fnTableDataOff,
      (maxFnId * 8) as i64,
      STB_LOCAL,
      STT_OBJECT,
      "__ms_fn_table" as u8*
    );
    for (let i = 0; i < maxFnId * 8; i += 1) this.data.writeByte(0);

    // .data: dynamic linear-memory base pointer (mmap PROT_NONE + mprotect RW on MEM_GROW)
    this.padData(8);
    this.symMemBase = this.addCSym(VSYM_DATA, this.data.len as i64, 8 as i64, STB_LOCAL, STT_OBJECT, "__ms_mem_base" as u8*);
    this.data.writeU32(0);
    this.data.writeU32(0);

    // .data: runtime state scalars
    this.padData(4);
    this.symInited = this.addCSym(VSYM_DATA, this.data.len as i64, 4 as i64, STB_LOCAL, STT_OBJECT, "__ms_inited" as u8*);
    this.data.writeU32(0);

    this.symMemPages = this.addCSym(VSYM_DATA, this.data.len as i64, 4 as i64, STB_LOCAL, STT_OBJECT, "__ms_mem_pages" as u8*);
    this.data.writeU32(this.initMemPages);

    this.symMemMaxPages = this.addCSym(VSYM_DATA, this.data.len as i64, 4 as i64, STB_LOCAL, STT_OBJECT, "__ms_mem_max_pages" as u8*);
    this.data.writeU32(this.maxMemPages);

    this.symSp = this.addCSym(VSYM_DATA, this.data.len as i64, 4 as i64, STB_LOCAL, STT_OBJECT, "__ms_sp" as u8*);
    this.data.writeU32(this.stackBase);

    this.symSpLimit = this.addCSym(VSYM_DATA, this.data.len as i64, 4 as i64, STB_LOCAL, STT_OBJECT, "__ms_sp_limit" as u8*);
    this.data.writeU32(this.stackLimit);

    this.symBump = this.addCSym(VSYM_DATA, this.data.len as i64, 4 as i64, STB_LOCAL, STT_OBJECT, "__ms_bump" as u8*);
    this.data.writeU32(this.bumpStart);

    // .data: module globals (8 bytes each, aligned)
    this.padData(8);
    for (let gi = 0; gi < mod.globalCount; gi += 1) {
      let off = this.data.len as i64;
      let gName = new ByteBuffer(32);
      gName.writeString("__ms_g_" as u8*);
      gName.writeDecimalI32(gi);
      gName.writeByte(0);
      this.symGlobal[gi] = this.addVSym(VSYM_DATA, off, 8 as i64, STB_LOCAL, STT_OBJECT, gName.data as usize, (gName.len - 1) as i32);
      let ik = mod.globalInitKind[gi] as i32;
      let ib = mod.globalInitBits[gi];
      let gTy = mod.globalTy[gi];
      if (ik == 2 && x64IsF32(mod, gTy)) {
        // globalInitBits holds f64 IEEE-754 bits even for f32 globals
        let tmp = alloc(4);
        (tmp as f32*)[0] = bitsToF64(ib) as f32;
        let f32bits = (tmp as i32*)[0];
        this.data.writeU32(f32bits);
        this.data.writeU32(0);
      } else if (ik == 1 || ik == 2) {
        this.data.writeU32((ib & (0xffffffff as i64)) as i32);
        this.data.writeU32(((ib >> (32 as i64)) & (0xffffffff as i64)) as i32);
      } else {
        this.data.writeU32(0);
        this.data.writeU32(0);
      }
    }

    // Internal helper function symbols
    this.symInitFn = this.addCSym(VSYM_TEXT, 0 as i64, 0 as i64, STB_LOCAL, STT_FUNC, "__ms_init" as u8*);
    this.symTrapStub = this.addCSym(VSYM_TEXT, 0 as i64, 0 as i64, STB_LOCAL, STT_FUNC, "__ms_trap_stub" as u8*);
    this.symCallInd1 = this.addCSym(VSYM_TEXT, 0 as i64, 0 as i64, STB_LOCAL, STT_FUNC, "__ms_call_indirect1" as u8*);
    this.symCallIndRange = this.addCSym(VSYM_TEXT, 0 as i64, 0 as i64, STB_LOCAL, STT_FUNC, "__ms_call_indirect_range" as u8*);
    if (this.usesThreads) {
      this.symThreadEntry = this.addCSym(VSYM_TEXT, 0 as i64, 0 as i64, STB_LOCAL, STT_FUNC, "__ms_thread_entry" as u8*);
      this.symGetSpPtr = this.addCSym(VSYM_TEXT, 0 as i64, 0 as i64, STB_LOCAL, STT_FUNC, "__ms_get_sp_ptr" as u8*);
    }

    // Function symbols & ret-slot scan (matching c23-mir.ms)
    for (let i = 0; i < mod.fnCount; i += 1) {
      let f = mod.getFunc(i);
      this.fnLbl[i] = this.enc.newLabel();
      this.fnTextOff[i] = 0;
      this.fnTextEnd[i] = 0;
      this.fnHasRetSlot[i] = 0u8;

      if (f.linkage != LINK_IMPORT && f.paramCount >= 1 &&
          x64BytesContains(f.namePtr, f.nameLen, "__vdisp_" as usize, 8) &&
          !x64IsVoid(mod, f.retTy)) {
        this.fnHasRetSlot[i] = 1u8;
      } else {
        for (let bi = 0; bi < f.blkCount; bi += 1) {
          let ii = f.blkFirstInst[bi];
          while (ii >= 0) {
            if ((f.instOp[ii] as i32) == MIR_OP_STACK_SLOT && f.instImm64[ii] == (3 as i64)) {
              this.fnHasRetSlot[i] = 1u8;
            }
            ii = f.instNext[ii];
          }
        }
      }

      if (f.linkage == LINK_IMPORT || f.linkage == LINK_EXTERN_C) {
        let sPtr = f.impSymPtr if f.impSymLen > 0 else f.namePtr;
        let sLen = f.impSymLen if f.impSymLen > 0 else f.nameLen;
        if (this.isExe) {
          this.symFunc[i] = this.addVSym(VSYM_TEXT, 0 as i64, 0 as i64, STB_LOCAL, STT_FUNC, sPtr, sLen);
        } else {
          this.symFunc[i] = this.addVSym(VSYM_UNDEF, 0 as i64, 0 as i64, STB_GLOBAL, STT_FUNC, sPtr, sLen);
        }
      } else if (f.linkage == LINK_EXPORT) {
        this.symFunc[i] = this.addVSym(VSYM_TEXT, 0 as i64, 0 as i64, STB_GLOBAL, STT_FUNC, f.namePtr, f.nameLen);
      } else {
        let lName = new ByteBuffer(48);
        lName.writeString("__ms_fn_" as u8*);
        lName.writeDecimalI32(f.id);
        lName.writeByte(0);
        this.symFunc[i] = this.addVSym(VSYM_TEXT, 0 as i64, 0 as i64, STB_LOCAL, STT_FUNC, lName.data as usize, (lName.len - 1) as i32);
      }
    }
  }

  private findFuncIdxById(fnId: i32): i32 {
    for (let i = 0; i < this.mod.fnCount; i += 1) {
      if (this.mod.getFunc(i).id == fnId) return i;
    }
    return -1;
  }

  // ─── Operand Load / Store Helpers ──────────────────────────────────────────
  // Always load into caller-chosen scratch register without disturbing dst/other operands.
  private loadGprVal(ra: X64FuncAlloc, v: i32, dstGpr: i32): void {
    if (v < 0 || v >= ra.valCount) {
      this.enc.movRI64(dstGpr, 0 as i64);
      return;
    }
    let k = ra.valLocKind[v];
    let idx = ra.valLocIdx[v];
    if (k == LOC_GPR) {
      this.enc.movRR64(dstGpr, idx);
    } else if (k == LOC_STACK) {
      this.enc.movRM64(dstGpr, X64_RBP, -idx);
    } else if (k == LOC_XMM) {
      this.enc.movqRX(dstGpr, idx);
    } else {
      this.enc.movRI64(dstGpr, 0 as i64);
    }
  }

  private storeGprVal(ra: X64FuncAlloc, v: i32, srcGpr: i32): void {
    if (v < 0 || v >= ra.valCount) return;
    let k = ra.valLocKind[v];
    let idx = ra.valLocIdx[v];
    if (k == LOC_GPR) {
      this.enc.movRR64(idx, srcGpr);
    } else if (k == LOC_STACK) {
      this.enc.movMR64(X64_RBP, -idx, srcGpr);
    } else if (k == LOC_XMM) {
      this.enc.movqXR(idx, srcGpr);
    }
  }

  private loadXmmVal(ra: X64FuncAlloc, fn: MirFunc, v: i32, dstXmm: i32): void {
    if (v < 0 || v >= ra.valCount) {
      this.enc.xorpdXX(dstXmm, dstXmm);
      return;
    }
    let k = ra.valLocKind[v];
    let idx = ra.valLocIdx[v];
    let isF32 = x64IsF32(this.mod, fn.valTy[v]);
    if (k == LOC_XMM) {
      if (isF32) this.enc.movssXX(dstXmm, idx);
      else this.enc.movsdXX(dstXmm, idx);
    } else if (k == LOC_STACK) {
      if (isF32) this.enc.movssXM(dstXmm, X64_RBP, -idx);
      else this.enc.movsdXM(dstXmm, X64_RBP, -idx);
    } else if (k == LOC_GPR) {
      this.enc.movqXR(dstXmm, idx);
    } else {
      this.enc.xorpdXX(dstXmm, dstXmm);
    }
  }

  private storeXmmVal(ra: X64FuncAlloc, fn: MirFunc, v: i32, srcXmm: i32): void {
    if (v < 0 || v >= ra.valCount) return;
    let k = ra.valLocKind[v];
    let idx = ra.valLocIdx[v];
    let isF32 = x64IsF32(this.mod, fn.valTy[v]);
    if (k == LOC_XMM) {
      if (isF32) this.enc.movssXX(idx, srcXmm);
      else this.enc.movsdXX(idx, srcXmm);
    } else if (k == LOC_STACK) {
      if (isF32) this.enc.movssMX(X64_RBP, -idx, srcXmm);
      else this.enc.movsdMX(X64_RBP, -idx, srcXmm);
    } else if (k == LOC_GPR) {
      this.enc.movqRX(idx, srcXmm);
    }
  }

  private loadVecVal(ra: X64FuncAlloc, v: i32, dstXmm: i32): void {
    if (v < 0 || v >= ra.valCount) {
      this.enc.pxorXX(dstXmm, dstXmm);
      return;
    }
    let k = ra.valLocKind[v];
    let idx = ra.valLocIdx[v];
    let is256 = ra.valIsVec256[v] != 0u8;
    if (k == LOC_XMM) {
      if (is256) this.enc.vmovdquYY(dstXmm, idx);
      else this.enc.movdquXX(dstXmm, idx);
    } else if (k == LOC_STACK) {
      if (is256) this.enc.vmovdquYM(dstXmm, X64_RBP, -idx);
      else this.enc.movdquXM(dstXmm, X64_RBP, -idx);
    } else if (k == LOC_GPR) {
      this.enc.movqXR(dstXmm, idx);
    } else {
      if (is256) this.enc.vpxorYYY(dstXmm, dstXmm, dstXmm);
      else this.enc.pxorXX(dstXmm, dstXmm);
    }
  }

  private storeVecVal(ra: X64FuncAlloc, v: i32, srcXmm: i32): void {
    if (v < 0 || v >= ra.valCount) return;
    let k = ra.valLocKind[v];
    let idx = ra.valLocIdx[v];
    let is256 = ra.valIsVec256[v] != 0u8;
    if (k == LOC_XMM) {
      if (is256) this.enc.vmovdquYY(idx, srcXmm);
      else this.enc.movdquXX(idx, srcXmm);
    } else if (k == LOC_STACK) {
      if (is256) this.enc.vmovdquMY(X64_RBP, -idx, srcXmm);
      else this.enc.movdquMX(X64_RBP, -idx, srcXmm);
    } else if (k == LOC_GPR) {
      this.enc.movqRX(idx, srcXmm);
    }
  }

  // Zero-extends a 32-bit pointer value in `gpr` so [R15 + gpr] is strictly in 32-bit linear mem.
  private zextPtrReg(gpr: i32): void {
    this.enc.movRR32(gpr, gpr);
  }

  // Typed memory load from [baseReg + idxReg] into GPR/XMM scratch.
  private emitTypedMemLoad(ty: i32, dstGpr: i32, dstXmm: i32, baseReg: i32, idxReg: i32): void {
    let mod = this.mod;
    let enc = this.enc;
    if (x64IsVec(mod, ty)) {
      if (mirTypeIsVec256(mod, ty)) enc.vmovdquYMSIB(dstXmm, baseReg, idxReg, 0, 0);
      else enc.movdquXMSIB(dstXmm, baseReg, idxReg, 0, 0);
      return;
    }
    if (x64IsF32(mod, ty)) {
      enc.movssXMSIB(dstXmm, baseReg, idxReg, 0, 0);
      return;
    }
    if (x64IsF64(mod, ty)) {
      enc.movsdXMSIB(dstXmm, baseReg, idxReg, 0, 0);
      return;
    }
    let sz = x64ByteSize(mod, ty);
    let sg = x64IsSigned(mod, ty);
    if (sz == 1) {
      if (sg) enc.movsxRM8_64SIB(dstGpr, baseReg, idxReg, 0, 0);
      else enc.movzxRM8_32SIB(dstGpr, baseReg, idxReg, 0, 0);
    } else if (sz == 2) {
      if (sg) enc.movsxRM16_64SIB(dstGpr, baseReg, idxReg, 0, 0);
      else enc.movzxRM16_32SIB(dstGpr, baseReg, idxReg, 0, 0);
    } else if (sz == 8) {
      enc.movRM64SIB(dstGpr, baseReg, idxReg, 0, 0);
    } else {
      if (sg) enc.movsxdRM32_64SIB(dstGpr, baseReg, idxReg, 0, 0);
      else enc.movRM32SIB(dstGpr, baseReg, idxReg, 0, 0);
    }
  }

  private emitTypedMemStore(ty: i32, baseReg: i32, idxReg: i32, srcGpr: i32, srcXmm: i32): void {
    let mod = this.mod;
    let enc = this.enc;
    if (x64IsVec(mod, ty)) {
      if (mirTypeIsVec256(mod, ty)) enc.vmovdquMYSIB(baseReg, idxReg, 0, 0, srcXmm);
      else enc.movdquMXSIB(baseReg, idxReg, 0, 0, srcXmm);
      return;
    }
    if (x64IsF32(mod, ty)) {
      enc.movssMXSIB(baseReg, idxReg, 0, 0, srcXmm);
      return;
    }
    if (x64IsF64(mod, ty)) {
      enc.movsdMXSIB(baseReg, idxReg, 0, 0, srcXmm);
      return;
    }
    let sz = x64ByteSize(mod, ty);
    if (sz == 1) enc.movMR8SIB(baseReg, idxReg, 0, 0, srcGpr);
    else if (sz == 2) enc.movMR16SIB(baseReg, idxReg, 0, 0, srcGpr);
    else if (sz == 8) enc.movMR64SIB(baseReg, idxReg, 0, 0, srcGpr);
    else enc.movMR32SIB(baseReg, idxReg, 0, 0, srcGpr);
  }

  // Inline zero-fill of [r15 + ptrReg] for `size` bytes (clobbers rax, rcx, rdi).
  private emitZeroMemConst(ptrReg: i32, sz: i32): void {
    if (sz <= 0) return;
    let enc = this.enc;
    if (sz <= 32) {
      enc.xorRR32(X64_RAX, X64_RAX);
      let off = 0;
      while (off + 8 <= sz) {
        enc.movMR64SIB(X64_R15, ptrReg, 0, off, X64_RAX);
        off += 8;
      }
      if (off + 4 <= sz) {
        enc.movMR32SIB(X64_R15, ptrReg, 0, off, X64_RAX);
        off += 4;
      }
      while (off < sz) {
        enc.movMR8SIB(X64_R15, ptrReg, 0, off, X64_RAX);
        off += 1;
      }
      return;
    }
    enc.leaRMSIB(X64_RDI, X64_R15, ptrReg, 0, 0);
    enc.xorRR32(X64_RAX, X64_RAX);
    enc.movRI32(X64_RCX, sz);
    enc.cld();
    enc.repStosb();
  }

  // ─── Runtime Helper Stubs ──────────────────────────────────────────────────
  private emitTrapStub(): void {
    this.enc.align(16, 0x90);
    let off = this.enc.pos();
    this.enc.bindLabel(this.trapLbl);
    this.vsOff[this.symTrapStub] = off as i64;
    this.enc.ud2();
    this.vsSize[this.symTrapStub] = (this.enc.pos() - off) as i64;
  }

  // `__ms_init()` — reserves contiguous PROT_NONE virtual heap via Linux sys_mmap,
  // commits initial pages via sys_mprotect(PROT_READ|PROT_WRITE), and copies .rodata.
  // Saves/restores ALL argument + scratch GPRs so prologue checks are transparent.
  private emitInitStub(): void {
    let enc = this.enc;
    enc.align(16, 0x90);
    let off = enc.pos();
    enc.bindLabel(this.initFnLbl);
    this.vsOff[this.symInitFn] = off as i64;

    enc.pushR(X64_RAX);
    enc.pushR(X64_RCX);
    enc.pushR(X64_RDX);
    enc.pushR(X64_RSI);
    enc.pushR(X64_RDI);
    enc.pushR(X64_R8);
    enc.pushR(X64_R9);
    enc.pushR(X64_R10);
    enc.pushR(X64_R11);

    let doneLbl = enc.newLabel();
    enc.movLoadRipSym32(X64_RAX, this.symInited, 0 as i64);
    enc.testRR32(X64_RAX, X64_RAX);
    enc.jccLabel(X64_CC_NE, doneLbl);

    enc.movRI32(X64_RAX, 1);
    enc.movStoreRipSym32(this.symInited, 0 as i64, X64_RAX);

    // Try mmap(0, RESERVE_MEM_PRIMARY, PROT_NONE, MAP_PRIV_ANON_NORESERVE, -1, 0)
    let mmapOkLbl = enc.newLabel();
    enc.movRI32(X64_RAX, SYS_MMAP);
    enc.xorRR32(X64_RDI, X64_RDI);
    enc.movRI64(X64_RSI, RESERVE_MEM_PRIMARY);
    enc.movRI32(X64_RDX, PROT_NONE);
    enc.movRI32(X64_R10, MAP_PRIV_ANON_NORESERVE);
    enc.movRI64(X64_R8, -1 as i64);
    enc.xorRR32(X64_R9, X64_R9);
    enc.syscall();
    enc.cmpRI64(X64_RAX, -4096);
    enc.jccLabel(X64_CC_BE, mmapOkLbl);

    // Fallback: mmap(0, RESERVE_MEM_FALLBACK, PROT_NONE, MAP_PRIV_ANON_NORESERVE, -1, 0)
    enc.movRI32(X64_RAX, (RESERVE_MEM_FALLBACK / WASM_PAGE_SIZE) as i32);
    enc.movStoreRipSym32(this.symMemMaxPages, 0 as i64, X64_RAX);
    enc.movRI32(X64_RAX, SYS_MMAP);
    enc.xorRR32(X64_RDI, X64_RDI);
    enc.movRI64(X64_RSI, RESERVE_MEM_FALLBACK);
    enc.movRI32(X64_RDX, PROT_NONE);
    enc.movRI32(X64_R10, MAP_PRIV_ANON_NORESERVE);
    enc.movRI64(X64_R8, -1 as i64);
    enc.xorRR32(X64_R9, X64_R9);
    enc.syscall();
    enc.cmpRI64(X64_RAX, -4096);
    enc.jccLabel(X64_CC_A, this.trapLbl);

    enc.bindLabel(mmapOkLbl);
    enc.movStoreRipSym64(this.symMemBase, 0 as i64, X64_RAX);

    // mprotect(base, initMemPages * 65536, PROT_READ | PROT_WRITE)
    enc.movRR64(X64_RDI, X64_RAX);
    enc.movRI64(X64_RSI, (this.initMemPages as i64) * WASM_PAGE_SIZE);
    enc.movRI32(X64_RDX, PROT_RW);
    enc.movRI32(X64_RAX, SYS_MPROTECT);
    enc.syscall();
    enc.testRR32(X64_RAX, X64_RAX);
    enc.jccLabel(X64_CC_NE, this.trapLbl);

    if (this.roInitLen > 0) {
      enc.movLoadRipSym64(X64_RDI, this.symMemBase, 0 as i64);
      enc.leaRipSym(X64_RSI, this.symRoInit, 0 as i64);
      enc.movRI32(X64_RCX, this.roInitLen);
      enc.cld();
      enc.repMovsb();
    }

    enc.bindLabel(doneLbl);
    enc.popR(X64_R11);
    enc.popR(X64_R10);
    enc.popR(X64_R9);
    enc.popR(X64_R8);
    enc.popR(X64_RDI);
    enc.popR(X64_RSI);
    enc.popR(X64_RDX);
    enc.popR(X64_RCX);
    enc.popR(X64_RAX);
    enc.ret();
    this.vsSize[this.symInitFn] = (enc.pos() - off) as i64;
  }

  // Linux x86-64 `_start` for standalone ET_EXEC:
  //   Calls `__ms_init()`, then `main()` (or all 0-arg exported `test_*`), then `exit_group(code)`.
  private emitStartStub(): i64 {
    let mod = this.mod;
    let enc = this.enc;
    enc.align(16, 0x90);
    let entryOff = enc.pos() as i64;

    // Align RSP to 16 bytes (SysV process entry has RSP 16-byte aligned).
    enc.xorRR32(X64_RBP, X64_RBP);
    enc.andRI64(X64_RSP, -16);
    enc.callLabel(this.initFnLbl);

    let mainIdx = -1;
    let testCount = 0;
    for (let i = 0; i < mod.fnCount; i += 1) {
      let f = mod.getFunc(i);
      if (f.linkage != LINK_EXPORT || f.paramCount != 0) continue;
      if (f.nameLen == 4 && bytesSliceEqual(f.namePtr, 4, "main" as usize, 4)) mainIdx = i;
      else if (f.nameLen >= 5 && x64BytesStartsWith(f.namePtr, f.nameLen, "test_" as usize, 5)) testCount += 1;
    }

    if (mainIdx >= 0) {
      let mf = mod.getFunc(mainIdx);
      enc.callLabel(this.fnLbl[mainIdx]);
      if (x64IsVoid(mod, mf.retTy)) {
        enc.xorRR32(X64_RDI, X64_RDI);
      } else {
        enc.movRR32(X64_RDI, X64_RAX);
      }
    } else if (testCount > 0) {
      // Accumulate failure flag in RBX (callee-saved across calls!)
      enc.xorRR32(X64_RBX, X64_RBX);
      for (let i = 0; i < mod.fnCount; i += 1) {
        let f = mod.getFunc(i);
        if (f.linkage != LINK_EXPORT || f.paramCount != 0) continue;
        if (f.nameLen >= 5 && x64BytesStartsWith(f.namePtr, f.nameLen, "test_" as usize, 5)) {
          // Reset shadow stack pointer between tests
          enc.movRI32(X64_RAX, this.stackBase);
          enc.movStoreRipSym32(this.symSp, 0 as i64, X64_RAX);
          enc.callLabel(this.fnLbl[i]);
          if (!x64IsVoid(mod, f.retTy)) {
            let okLbl = enc.newLabel();
            enc.testRR32(X64_RAX, X64_RAX);
            enc.jccLabel(X64_CC_E, okLbl);
            enc.movRI32(X64_RBX, 1);
            enc.bindLabel(okLbl);
          }
        }
      }
      enc.movRR32(X64_RDI, X64_RBX);
    } else {
      enc.xorRR32(X64_RDI, X64_RDI);
    }

    // syscall exit_group(rdi) = 231
    enc.movRI32(X64_RAX, 231);
    enc.syscall();
    enc.ud2();
    return entryOff;
  }

  private emitIndirectDispatchers(): void {
    let enc = this.enc;
    // __ms_call_indirect1(edi=fnIdx, esi=a0) -> eax
    enc.align(16, 0x90);
    let o1 = enc.pos();
    enc.bindLabel(this.callInd1Lbl);
    this.vsOff[this.symCallInd1] = o1 as i64;
    enc.cmpRI32(X64_RDI, this.fnTableLen);
    enc.jccLabel(X64_CC_AE, this.trapLbl);
    enc.leaRipSym(X64_R10, this.symFnTable, 0 as i64);
    enc.movRR32(X64_RAX, X64_RDI);
    enc.movRM64SIB(X64_R11, X64_R10, X64_RAX, 3, 0);
    enc.testRR64(X64_R11, X64_R11);
    enc.jccLabel(X64_CC_E, this.trapLbl);
    enc.movRR64(X64_RDI, X64_RSI);
    enc.xorRR32(X64_RAX, X64_RAX);
    enc.jmpR64(X64_R11);
    this.vsSize[this.symCallInd1] = (enc.pos() - o1) as i64;

    // __ms_call_indirect_range(edi=fnIdx, esi=lo, edx=hi, ecx=ctx) -> eax
    enc.align(16, 0x90);
    let o2 = enc.pos();
    enc.bindLabel(this.callIndRangeLbl);
    this.vsOff[this.symCallIndRange] = o2 as i64;
    enc.cmpRI32(X64_RDI, this.fnTableLen);
    enc.jccLabel(X64_CC_AE, this.trapLbl);
    enc.leaRipSym(X64_R10, this.symFnTable, 0 as i64);
    enc.movRR32(X64_RAX, X64_RDI);
    enc.movRM64SIB(X64_R11, X64_R10, X64_RAX, 3, 0);
    enc.testRR64(X64_R11, X64_R11);
    enc.jccLabel(X64_CC_E, this.trapLbl);
    enc.movRR64(X64_RDI, X64_RSI);
    enc.movRR64(X64_RSI, X64_RDX);
    enc.movRR64(X64_RDX, X64_RCX);
    enc.xorRR32(X64_RAX, X64_RAX);
    enc.jmpR64(X64_R11);
    this.vsSize[this.symCallIndRange] = (enc.pos() - o2) as i64;

    if (this.usesThreads) {
      // __ms_thread_entry (reached only in child after clone syscall):
      // Stack top has [fnPtr: u64, arg: u64].
      enc.align(16, 0x90);
      let ot = enc.pos();
      enc.bindLabel(this.threadEntryLbl);
      this.vsOff[this.symThreadEntry] = ot as i64;
      enc.popR(X64_R11); // fnPtr
      enc.popR(X64_RDI); // arg
      enc.andRI64(X64_RSP, -16);
      enc.xorRR32(X64_RBP, X64_RBP);
      enc.xorRR32(X64_RAX, X64_RAX);
      enc.callR64(X64_R11);
      // SYS_exit(0) — kernel clears joinFutex and wakes futex waiters
      enc.xorRR32(X64_RDI, X64_RDI);
      enc.movRI32(X64_RAX, SYS_EXIT);
      enc.syscall();
      enc.ud2();
      this.vsSize[this.symThreadEntry] = (enc.pos() - ot) as i64;

      // __ms_get_sp_ptr() -> rax = pointer to { sp: u32, spLimit: u32 } for current thread.
      // Preserves rcx, rdx, rsi, rdi, r8, r9, r10, r11 so callers can invoke it freely.
      enc.align(16, 0x90);
      let os = enc.pos();
      enc.bindLabel(this.getSpPtrLbl);
      this.vsOff[this.symGetSpPtr] = os as i64;
      enc.pushR(X64_RCX);
      enc.pushR(X64_RDX);
      enc.pushR(X64_RSI);
      enc.pushR(X64_RDI);
      enc.pushR(X64_R8);
      enc.pushR(X64_R9);
      enc.pushR(X64_R10);
      enc.pushR(X64_R11);
      enc.movRI32(X64_RAX, SYS_GETTID);
      enc.syscall();
      enc.movRR32(X64_RCX, X64_RAX);
      enc.leaRipSym(X64_RSI, this.symThreadTbl, 0 as i64);
      enc.xorRR32(X64_R10, X64_R10);
      let spLoop = enc.newLabel();
      let spFound = enc.newLabel();
      let spMiss = enc.newLabel();
      let spDone = enc.newLabel();
      enc.bindLabel(spLoop);
      enc.cmpRI32(X64_R10, MAX_THREADS);
      enc.jccLabel(X64_CC_GE, spMiss);
      enc.movRM32(X64_RDX, X64_RSI, 8);
      enc.testRR32(X64_RDX, X64_RDX);
      let spNext = enc.newLabel();
      enc.jccLabel(X64_CC_E, spNext);
      enc.movRM32(X64_RDX, X64_RSI, 0);
      enc.cmpRR32(X64_RDX, X64_RCX);
      enc.jccLabel(X64_CC_E, spFound);
      enc.bindLabel(spNext);
      enc.addRI64(X64_RSI, THREAD_SLOT_SIZE);
      enc.addRI32(X64_R10, 1);
      enc.jmpLabel(spLoop);
      enc.bindLabel(spFound);
      enc.leaRM(X64_RAX, X64_RSI, 24);
      enc.jmpLabel(spDone);
      enc.bindLabel(spMiss);
      enc.leaRipSym(X64_RAX, this.symSp, 0 as i64);
      enc.bindLabel(spDone);
      enc.popR(X64_R11);
      enc.popR(X64_R10);
      enc.popR(X64_R9);
      enc.popR(X64_R8);
      enc.popR(X64_RDI);
      enc.popR(X64_RSI);
      enc.popR(X64_RDX);
      enc.popR(X64_RCX);
      enc.ret();
      this.vsSize[this.symGetSpPtr] = (enc.pos() - os) as i64;
    }
  }

  // Thread-safe shadow-stack helpers (zero overhead when !this.usesThreads)
  private emitLoadSp(dstGpr: i32): void {
    let enc = this.enc;
    if (!this.usesThreads) {
      enc.movLoadRipSym32(dstGpr, this.symSp, 0 as i64);
      return;
    }
    if (dstGpr != X64_RAX) enc.pushR(X64_RAX);
    enc.callLabel(this.getSpPtrLbl);
    enc.movRM32(dstGpr, X64_RAX, 0);
    if (dstGpr != X64_RAX) enc.popR(X64_RAX);
  }

  private emitStoreSp(srcGpr: i32): void {
    let enc = this.enc;
    if (!this.usesThreads) {
      enc.movStoreRipSym32(this.symSp, 0 as i64, srcGpr);
      return;
    }
    enc.pushR(X64_RAX);
    enc.callLabel(this.getSpPtrLbl);
    enc.movMR32(X64_RAX, 0, srcGpr);
    enc.popR(X64_RAX);
  }

  private emitLoadSpLimit(dstGpr: i32): void {
    let enc = this.enc;
    if (!this.usesThreads) {
      enc.movLoadRipSym32(dstGpr, this.symSpLimit, 0 as i64);
      return;
    }
    if (dstGpr != X64_RAX) enc.pushR(X64_RAX);
    enc.callLabel(this.getSpPtrLbl);
    enc.movRM32(dstGpr, X64_RAX, 4);
    if (dstGpr != X64_RAX) enc.popR(X64_RAX);
  }

  // ─── Edge Parallel Copies ──────────────────────────────────────────────────
  private emitEdgeCopies(ra: X64FuncAlloc, fn: MirFunc, targetBlk: i32, argStart: i32, argCount: i32): void {
    if (argCount <= 0 || targetBlk < 0 || targetBlk >= fn.blkCount) return;
    let pStart = fn.blkParamStart[targetBlk];
    let pCount = fn.blkParamCount[targetBlk];
    let n = argCount if argCount < pCount else pCount;
    if (n <= 0) return;
    this.pc.reset();
    for (let i = 0; i < n; i += 1) {
      let srcV = fn.argPool[argStart + i];
      let dstV = fn.argPool[pStart + i];
      if (srcV < 0 || dstV < 0 || srcV >= ra.valCount || dstV >= ra.valCount) continue;
      let fKind = 3 if ra.valIsVec256[dstV] != 0u8 else (2 if ra.valIsVec[dstV] != 0u8 else (1 if ra.valIsFloat[dstV] != 0u8 else 0));
      this.pc.addKind(ra.valLocKind[dstV], ra.valLocIdx[dstV], ra.valLocKind[srcV], ra.valLocIdx[srcV], fKind);
    }
    this.pc.emit(this.enc, ra.parCopyTmpOff);
  }

  // ─── Call Sequence (System V AMD64 ABI) ────────────────────────────────────
  private emitCallArgsAndCall(
    ra: X64FuncAlloc,
    fn: MirFunc,
    argPoolStart: i32,
    argCount: i32,
    retTy: i32,
    dstV: i32,
    isIndirect: bool,
    calleeIdx: i32,
    fnIdxVal: i32
  ): void {
    let enc = this.enc;
    let mod = this.mod;

    // 1. For indirect calls, bounds-check & load target function pointer into [rbp - parCopyTmpOff]
    if (isIndirect) {
      this.loadGprVal(ra, fnIdxVal, X64_RAX);
      enc.cmpRI32(X64_RAX, this.fnTableLen);
      enc.jccLabel(X64_CC_AE, this.trapLbl);
      enc.leaRipSym(X64_R10, this.symFnTable, 0 as i64);
      enc.movRR32(X64_RAX, X64_RAX);
      enc.movRM64SIB(X64_R11, X64_R10, X64_RAX, 3, 0);
      enc.testRR64(X64_R11, X64_R11);
      enc.jccLabel(X64_CC_E, this.trapLbl);
      enc.movMR64(X64_RBP, -ra.parCopyTmpOff, X64_R11);
    }

    // 2. Partition args into register args (6 int, 8 xmm) and stack overflow args
    let intCnt = 0;
    let xmmCnt = 0;
    let stackCap = argCount + 1;
    let stackArgs = alloc((stackCap as usize) * 4) as i32*;
    let stackCnt = 0;

    for (let k = 0; k < argCount; k += 1) {
      let av = fn.argPool[argPoolStart + k];
      let isF = av >= 0 && av < ra.valCount && ra.valIsFloat[av] != 0u8;
      if (isF) {
        if (xmmCnt < 8) xmmCnt += 1;
        else { stackArgs[stackCnt] = av; stackCnt += 1; }
      } else {
        if (intCnt < 6) intCnt += 1;
        else { stackArgs[stackCnt] = av; stackCnt += 1; }
      }
    }

    // 3. Push stack overflow args right-to-left (with 8B pad if odd to preserve 16B alignment)
    let pad = (stackCnt & 1) != 0;
    if (pad) enc.subRI64(X64_RSP, 8);
    let si = stackCnt - 1;
    while (si >= 0) {
      let av = stackArgs[si];
      this.loadGprVal(ra, av, X64_R10);
      enc.pushR(X64_R10);
      si -= 1;
    }

    // 4. Parallel-copy register arguments into ABI regs (handles aliasing cleanly)
    this.pc.reset();
    let ii = 0;
    let xi = 0;
    for (let k = 0; k < argCount; k += 1) {
      let av = fn.argPool[argPoolStart + k];
      if (av < 0 || av >= ra.valCount) continue;
      let isF = ra.valIsFloat[av] != 0u8;
      if (isF) {
        if (xi < 8) {
          let fk = 3 if ra.valIsVec256[av] != 0u8 else (2 if ra.valIsVec[av] != 0u8 else 1);
          this.pc.addKind(LOC_XMM, abiXmmArgReg(xi), ra.valLocKind[av], ra.valLocIdx[av], fk);
          xi += 1;
        }
      } else {
        if (ii < 6) {
          this.pc.addKind(LOC_GPR, abiIntArgReg(ii), ra.valLocKind[av], ra.valLocIdx[av], 0);
          ii += 1;
        }
      }
    }
    this.pc.emit(enc, ra.parCopyTmpOff);

    // 5. Emit call (vzeroupper before calls when function uses YMM registers)
    if (ra.usesYmm) enc.vzeroupper();
    if (isIndirect) {
      enc.movRM64(X64_R11, X64_RBP, -ra.parCopyTmpOff);
      enc.movRI32(X64_RAX, xmmCnt);
      enc.callR64(X64_R11);
    } else {
      let cIdx = this.findFuncIdxById(calleeIdx);
      if (cIdx < 0) {
        this.fail("direct call target function not found" as u8*);
        return;
      }
      let cf = mod.getFunc(cIdx);
      if (cf.linkage == LINK_IMPORT || cf.linkage == LINK_EXTERN_C) {
        enc.movRI32(X64_RAX, xmmCnt);
        enc.callSym(this.symFunc[cIdx]);
      } else {
        enc.callLabel(this.fnLbl[cIdx]);
      }
    }

    // 6. Clean up stack args
    let stackAdj = (stackCnt + (1 if pad else 0)) * 8;
    if (stackAdj > 0) enc.addRI64(X64_RSP, stackAdj);

    // 7. Store return value
    if (dstV >= 0 && !x64IsVoid(mod, retTy)) {
      if (x64IsVec(mod, retTy)) {
        this.storeVecVal(ra, dstV, X64_XMM0);
      } else if (mirTypeIsFloat(mod, retTy)) {
        this.storeXmmVal(ra, fn, dstV, X64_XMM0);
      } else {
        this.storeGprVal(ra, dstV, X64_RAX);
      }
    }
  }

  // ─── Instruction Emission ──────────────────────────────────────────────────
  private emitInst(ra: X64FuncAlloc, fn: MirFunc, ii: i32): void {
    let mod = this.mod;
    let enc = this.enc;
    let op = fn.instOp[ii] as i32;
    let ty = fn.instTy[ii];
    let dst = fn.instDstVal[ii];
    let ast = fn.instArgStart[ii];
    let ac = fn.instArgCount[ii] as i32;
    let ex = fn.instExtra[ii];
    let imm = fn.instImm64[ii];
    let is64 = x64IsI64(mod, ty);
    let isF32 = x64IsF32(mod, ty);

    switch (op) {
      case MIR_OP_NOP:
      case MIR_OP_PROVED_GUARD:
      case MIR_OP_GHOST_ASSERT:
        return;

      case MIR_OP_LINEAR_MAKE:
      case MIR_OP_LINEAR_CONSUME: {
        if (dst >= 0 && !x64IsVoid(mod, ty) && ac >= 1) {
          let srcV = fn.argPool[ast];
          if (ra.valIsVec[dst] != 0u8) {
            this.loadVecVal(ra, srcV, X64_XMM14);
            this.storeVecVal(ra, dst, X64_XMM14);
          } else if (ra.valIsFloat[dst] != 0u8) {
            this.loadXmmVal(ra, fn, srcV, X64_XMM14);
            this.storeXmmVal(ra, fn, dst, X64_XMM14);
          } else {
            this.loadGprVal(ra, srcV, X64_R10);
            this.storeGprVal(ra, dst, X64_R10);
          }
        }
        return;
      }

      case MIR_OP_CONST_INT: {
        enc.movRI64(X64_R10, imm);
        this.storeGprVal(ra, dst, X64_R10);
        return;
      }
      case MIR_OP_CONST_BOOL: {
        enc.movRI32(X64_R10, 1 if imm != (0 as i64) else 0);
        this.storeGprVal(ra, dst, X64_R10);
        return;
      }
      case MIR_OP_CONST_NULL: {
        enc.movRI32(X64_R10, 0);
        this.storeGprVal(ra, dst, X64_R10);
        return;
      }
      case MIR_OP_CONST_FLOAT: {
        // MIR_OP_CONST_FLOAT always stores IEEE-754 f64 bits in instImm64 (even for f32).
        enc.movRI64(X64_R10, imm);
        enc.movqXR(X64_XMM14, X64_R10);
        if (isF32) enc.cvtsd2ssXX(X64_XMM14, X64_XMM14);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case MIR_OP_STR_ADDR:
      case MIR_OP_FN_ADDR: {
        enc.movRI32(X64_R10, imm as i32);
        this.storeGprVal(ra, dst, X64_R10);
        return;
      }
      case MIR_OP_COPY: {
        let srcV = fn.argPool[ast];
        if (ra.valIsVec[dst] != 0u8) {
          this.loadVecVal(ra, srcV, X64_XMM14);
          this.storeVecVal(ra, dst, X64_XMM14);
        } else if (ra.valIsFloat[dst] != 0u8) {
          this.loadXmmVal(ra, fn, srcV, X64_XMM14);
          this.storeXmmVal(ra, fn, dst, X64_XMM14);
        } else {
          this.loadGprVal(ra, srcV, X64_R10);
          this.storeGprVal(ra, dst, X64_R10);
        }
        return;
      }
      case MIR_OP_SELECT:
      case MIR_OP_SELECT_CT: {
        let condV = fn.argPool[ast];
        let tV = fn.argPool[ast + 1];
        let fV = fn.argPool[ast + 2];
        this.loadGprVal(ra, condV, X64_RAX);
        if (ra.valIsVec[dst] != 0u8) {
          // Branchless 128-bit vector select: (mask & t) | (~mask & f)
          enc.xorRR32(X64_R10, X64_R10);
          enc.testRR32(X64_RAX, X64_RAX);
          enc.setccR(X64_CC_NE, X64_R10);
          enc.negR32(X64_R10); // 0 or 0xffffffff
          enc.movdXR(X64_XMM14, X64_R10);
          enc.pshufdXXI(X64_XMM14, X64_XMM14, 0);
          enc.movdquMX(X64_RBP, -ra.vecTmpOff, X64_XMM14);
          this.loadVecVal(ra, tV, X64_XMM15);
          enc.pandXX(X64_XMM14, X64_XMM15);
          enc.movdquMX(X64_RBP, -ra.parCopyTmpOff, X64_XMM14);
          enc.movdquXM(X64_XMM14, X64_RBP, -ra.vecTmpOff);
          this.loadVecVal(ra, fV, X64_XMM15);
          enc.pandnXX(X64_XMM14, X64_XMM15);
          enc.movdquXM(X64_XMM15, X64_RBP, -ra.parCopyTmpOff);
          enc.porXX(X64_XMM14, X64_XMM15);
          this.storeVecVal(ra, dst, X64_XMM14);
        } else if (ra.valIsFloat[dst] != 0u8) {
          // Branchless float select via bitmask (constant-time safe for SELECT_CT too!)
          this.loadXmmVal(ra, fn, tV, X64_XMM14);
          this.loadXmmVal(ra, fn, fV, X64_XMM15);
          enc.movqRX(X64_R10, X64_XMM14);
          enc.movqRX(X64_R11, X64_XMM15);
          enc.testRR32(X64_RAX, X64_RAX);
          enc.cmovccRR64(X64_CC_NE, X64_R11, X64_R10);
          enc.movqXR(X64_XMM14, X64_R11);
          this.storeXmmVal(ra, fn, dst, X64_XMM14);
        } else {
          this.loadGprVal(ra, tV, X64_R10);
          this.loadGprVal(ra, fV, X64_R11);
          enc.testRR32(X64_RAX, X64_RAX);
          enc.cmovccRR64(X64_CC_NE, X64_R11, X64_R10);
          this.storeGprVal(ra, dst, X64_R11);
        }
        return;
      }

      // ─── Integer Arithmetic & Bitwise ──────────────────────────────────────
      case MIR_OP_ADD:
      case MIR_OP_SUB:
      case MIR_OP_MUL:
      case MIR_OP_AND:
      case MIR_OP_OR:
      case MIR_OP_XOR: {
        this.loadGprVal(ra, fn.argPool[ast], X64_R10);
        this.loadGprVal(ra, fn.argPool[ast + 1], X64_R11);
        let ovfTrap = (op == MIR_OP_ADD || op == MIR_OP_SUB || op == MIR_OP_MUL) &&
          instOvfMode(fn.instFlags[ii] as i32) == OVF_TRAP &&
          x64IsSigned(mod, ty) &&
          ty >= 0 && ty < mod.tyCount && mod.tyKind[ty] == MIR_TY_INT &&
          (mod.tyBits[ty] == 32 || mod.tyBits[ty] == 64);
        if (is64) {
          if (op == MIR_OP_ADD) enc.addRR64(X64_R10, X64_R11);
          else if (op == MIR_OP_SUB) enc.subRR64(X64_R10, X64_R11);
          else if (op == MIR_OP_MUL) enc.imulRR64(X64_R10, X64_R11);
          else if (op == MIR_OP_AND) enc.andRR64(X64_R10, X64_R11);
          else if (op == MIR_OP_OR) enc.orRR64(X64_R10, X64_R11);
          else enc.xorRR64(X64_R10, X64_R11);
        } else {
          if (op == MIR_OP_ADD) enc.addRR32(X64_R10, X64_R11);
          else if (op == MIR_OP_SUB) enc.subRR32(X64_R10, X64_R11);
          else if (op == MIR_OP_MUL) enc.imulRR32(X64_R10, X64_R11);
          else if (op == MIR_OP_AND) enc.andRR32(X64_R10, X64_R11);
          else if (op == MIR_OP_OR) enc.orRR32(X64_R10, X64_R11);
          else enc.xorRR32(X64_R10, X64_R11);
        }
        if (ovfTrap) enc.jccLabel(X64_CC_O, this.trapLbl);
        this.storeGprVal(ra, dst, X64_R10);
        return;
      }

      case MIR_OP_SHL:
      case MIR_OP_LSHR:
      case MIR_OP_ASHR: {
        this.loadGprVal(ra, fn.argPool[ast], X64_R10);
        this.loadGprVal(ra, fn.argPool[ast + 1], X64_RCX);
        if (is64) {
          if (op == MIR_OP_SHL) enc.shlRCL64(X64_R10);
          else if (op == MIR_OP_LSHR) enc.shrRCL64(X64_R10);
          else enc.sarRCL64(X64_R10);
        } else {
          if (op == MIR_OP_SHL) enc.shlRCL32(X64_R10);
          else if (op == MIR_OP_LSHR) enc.shrRCL32(X64_R10);
          else enc.sarRCL32(X64_R10);
        }
        this.storeGprVal(ra, dst, X64_R10);
        return;
      }

      case MIR_OP_SDIV:
      case MIR_OP_SREM:
      case MIR_OP_UDIV:
      case MIR_OP_UREM: {
        this.loadGprVal(ra, fn.argPool[ast], X64_RAX);
        this.loadGprVal(ra, fn.argPool[ast + 1], X64_R10);
        // Guard div-by-zero -> ud2 trap
        if (is64) enc.testRR64(X64_R10, X64_R10);
        else enc.testRR32(X64_R10, X64_R10);
        enc.jccLabel(X64_CC_E, this.trapLbl);

        if (op == MIR_OP_SDIV || op == MIR_OP_SREM) {
          let doDivLbl = enc.newLabel();
          let doneDivLbl = enc.newLabel();
          if (is64) {
            enc.cmpRI64(X64_R10, -1);
            enc.jccLabel(X64_CC_NE, doDivLbl);
            enc.movRI64(X64_R11, (-9223372036854775807 as i64) - (1 as i64));
            enc.cmpRR64(X64_RAX, X64_R11);
            enc.jccLabel(X64_CC_NE, doDivLbl);
          } else {
            enc.cmpRI32(X64_R10, -1);
            enc.jccLabel(X64_CC_NE, doDivLbl);
            enc.cmpRI32(X64_RAX, -2147483648);
            enc.jccLabel(X64_CC_NE, doDivLbl);
          }
          if (op == MIR_OP_SDIV) {
            enc.jmpLabel(this.trapLbl);
          } else {
            // INT_MIN % -1 == 0
            enc.xorRR32(X64_RDX, X64_RDX);
            enc.jmpLabel(doneDivLbl);
          }
          enc.bindLabel(doDivLbl);
          if (is64) { enc.cqo(); enc.idivR64(X64_R10); }
          else { enc.cdq(); enc.idivR32(X64_R10); }
          enc.bindLabel(doneDivLbl);
        } else {
          enc.xorRR32(X64_RDX, X64_RDX);
          if (is64) enc.divR64(X64_R10);
          else enc.divR32(X64_R10);
        }

        if (op == MIR_OP_SREM || op == MIR_OP_UREM) {
          this.storeGprVal(ra, dst, X64_RDX);
        } else {
          this.storeGprVal(ra, dst, X64_RAX);
        }
        return;
      }

      case MIR_OP_NEG: {
        this.loadGprVal(ra, fn.argPool[ast], X64_R10);
        if (is64) enc.negR64(X64_R10);
        else enc.negR32(X64_R10);
        this.storeGprVal(ra, dst, X64_R10);
        return;
      }
      case MIR_OP_BITNOT: {
        this.loadGprVal(ra, fn.argPool[ast], X64_R10);
        if (is64) enc.notR64(X64_R10);
        else enc.notR32(X64_R10);
        this.storeGprVal(ra, dst, X64_R10);
        return;
      }
      case MIR_OP_LNOT: {
        this.loadGprVal(ra, fn.argPool[ast], X64_R10);
        enc.testRR32(X64_R10, X64_R10);
        enc.setccR(X64_CC_E, X64_R10);
        enc.movzxRR8_32(X64_R10, X64_R10);
        this.storeGprVal(ra, dst, X64_R10);
        return;
      }

      // ─── SSE2 Scalar Float Ops ─────────────────────────────────────────────
      case MIR_OP_FADD:
      case MIR_OP_FSUB:
      case MIR_OP_FMUL:
      case MIR_OP_FDIV: {
        this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        this.loadXmmVal(ra, fn, fn.argPool[ast + 1], X64_XMM15);
        if (isF32) {
          if (op == MIR_OP_FADD) enc.addssXX(X64_XMM14, X64_XMM15);
          else if (op == MIR_OP_FSUB) enc.subssXX(X64_XMM14, X64_XMM15);
          else if (op == MIR_OP_FMUL) enc.mulssXX(X64_XMM14, X64_XMM15);
          else enc.divssXX(X64_XMM14, X64_XMM15);
        } else {
          if (op == MIR_OP_FADD) enc.addsdXX(X64_XMM14, X64_XMM15);
          else if (op == MIR_OP_FSUB) enc.subsdXX(X64_XMM14, X64_XMM15);
          else if (op == MIR_OP_FMUL) enc.mulsdXX(X64_XMM14, X64_XMM15);
          else enc.divsdXX(X64_XMM14, X64_XMM15);
        }
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case MIR_OP_FMA: {
        this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        this.loadXmmVal(ra, fn, fn.argPool[ast + 1], X64_XMM15);
        if (isF32) enc.mulssXX(X64_XMM14, X64_XMM15);
        else enc.mulsdXX(X64_XMM14, X64_XMM15);
        this.loadXmmVal(ra, fn, fn.argPool[ast + 2], X64_XMM15);
        if (isF32) enc.addssXX(X64_XMM14, X64_XMM15);
        else enc.addsdXX(X64_XMM14, X64_XMM15);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case MIR_OP_FREM: {
        // a - trunc(a / b) * b
        this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        this.loadXmmVal(ra, fn, fn.argPool[ast + 1], X64_XMM15);
        if (isF32) {
          enc.movdRX(X64_R10, X64_XMM14);
          enc.divssXX(X64_XMM14, X64_XMM15);
          enc.roundssXXI(X64_XMM14, X64_XMM14, 3); // trunc toward zero
          enc.mulssXX(X64_XMM14, X64_XMM15);
          enc.movdXR(X64_XMM15, X64_R10);
          enc.subssXX(X64_XMM15, X64_XMM14);
          this.storeXmmVal(ra, fn, dst, X64_XMM15);
        } else {
          enc.movqRX(X64_R10, X64_XMM14);
          enc.divsdXX(X64_XMM14, X64_XMM15);
          enc.roundsdXXI(X64_XMM14, X64_XMM14, 3);
          enc.mulsdXX(X64_XMM14, X64_XMM15);
          enc.movqXR(X64_XMM15, X64_R10);
          enc.subsdXX(X64_XMM15, X64_XMM14);
          this.storeXmmVal(ra, fn, dst, X64_XMM15);
        }
        return;
      }
      case MIR_OP_FNEG: {
        this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        if (isF32) {
          enc.movdRX(X64_R10, X64_XMM14);
          enc.xorRI32(X64_R10, -2147483648); // flip sign bit
          enc.movdXR(X64_XMM14, X64_R10);
        } else {
          enc.movqRX(X64_R10, X64_XMM14);
          enc.movRI64(X64_R11, (-9223372036854775807 as i64) - (1 as i64));
          enc.xorRR64(X64_R10, X64_R11);
          enc.movqXR(X64_XMM14, X64_R10);
        }
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }

      // ─── Comparisons ───────────────────────────────────────────────────────
      case MIR_OP_ICMP: {
        let lv = fn.argPool[ast];
        let rv = fn.argPool[ast + 1];
        let cmp64 = x64IsI64(mod, fn.valTy[lv]);
        this.loadGprVal(ra, lv, X64_R10);
        this.loadGprVal(ra, rv, X64_R11);
        if (cmp64) enc.cmpRR64(X64_R10, X64_R11);
        else enc.cmpRR32(X64_R10, X64_R11);
        enc.setccR(x64MirCcToInt(ex), X64_R10);
        enc.movzxRR8_32(X64_R10, X64_R10);
        this.storeGprVal(ra, dst, X64_R10);
        return;
      }
      case MIR_OP_FCMP: {
        let lv = fn.argPool[ast];
        let rv = fn.argPool[ast + 1];
        let f32Cmp = x64IsF32(mod, fn.valTy[lv]);
        this.loadXmmVal(ra, fn, lv, X64_XMM14);
        this.loadXmmVal(ra, fn, rv, X64_XMM15);
        if (ex == MIR_CC_EQ) {
          if (f32Cmp) enc.ucomissXX(X64_XMM14, X64_XMM15);
          else enc.ucomisdXX(X64_XMM14, X64_XMM15);
          enc.setccR(X64_CC_E, X64_R10);
          enc.setccR(X64_CC_NP, X64_R11);
          enc.andRR32(X64_R10, X64_R11);
          enc.movzxRR8_32(X64_R10, X64_R10);
        } else if (ex == MIR_CC_NE) {
          if (f32Cmp) enc.ucomissXX(X64_XMM14, X64_XMM15);
          else enc.ucomisdXX(X64_XMM14, X64_XMM15);
          enc.setccR(X64_CC_NE, X64_R10);
          enc.setccR(X64_CC_P, X64_R11);
          enc.orRR32(X64_R10, X64_R11);
          enc.movzxRR8_32(X64_R10, X64_R10);
        } else if (ex == MIR_CC_SLT || ex == MIR_CC_ULT) {
          if (f32Cmp) enc.ucomissXX(X64_XMM15, X64_XMM14);
          else enc.ucomisdXX(X64_XMM15, X64_XMM14);
          enc.setccR(X64_CC_A, X64_R10);
          enc.movzxRR8_32(X64_R10, X64_R10);
        } else if (ex == MIR_CC_SLE || ex == MIR_CC_ULE) {
          if (f32Cmp) enc.ucomissXX(X64_XMM15, X64_XMM14);
          else enc.ucomisdXX(X64_XMM15, X64_XMM14);
          enc.setccR(X64_CC_AE, X64_R10);
          enc.movzxRR8_32(X64_R10, X64_R10);
        } else if (ex == MIR_CC_SGT || ex == MIR_CC_UGT) {
          if (f32Cmp) enc.ucomissXX(X64_XMM14, X64_XMM15);
          else enc.ucomisdXX(X64_XMM14, X64_XMM15);
          enc.setccR(X64_CC_A, X64_R10);
          enc.movzxRR8_32(X64_R10, X64_R10);
        } else {
          if (f32Cmp) enc.ucomissXX(X64_XMM14, X64_XMM15);
          else enc.ucomisdXX(X64_XMM14, X64_XMM15);
          enc.setccR(X64_CC_AE, X64_R10);
          enc.movzxRR8_32(X64_R10, X64_R10);
        }
        this.storeGprVal(ra, dst, X64_R10);
        return;
      }

      // ─── Casts ─────────────────────────────────────────────────────────────
      case MIR_OP_CAST: {
        let srcV = fn.argPool[ast];
        let srcTy = fn.valTy[srcV];
        let srcSz = x64ByteSize(mod, srcTy);
        let dstSz = x64ByteSize(mod, ty);
        let srcF = mirTypeIsFloat(mod, srcTy);
        let dstF = mirTypeIsFloat(mod, ty);

        if (ex == CAST_BITCAST) {
          if (srcF && !dstF) {
            this.loadXmmVal(ra, fn, srcV, X64_XMM14);
            if (x64IsF32(mod, srcTy)) enc.movdRX(X64_R10, X64_XMM14);
            else enc.movqRX(X64_R10, X64_XMM14);
            this.storeGprVal(ra, dst, X64_R10);
          } else if (!srcF && dstF) {
            this.loadGprVal(ra, srcV, X64_R10);
            if (isF32) enc.movdXR(X64_XMM14, X64_R10);
            else enc.movqXR(X64_XMM14, X64_R10);
            this.storeXmmVal(ra, fn, dst, X64_XMM14);
          } else if (srcF && dstF) {
            this.loadXmmVal(ra, fn, srcV, X64_XMM14);
            this.storeXmmVal(ra, fn, dst, X64_XMM14);
          } else {
            this.loadGprVal(ra, srcV, X64_R10);
            if (dstSz <= 4) enc.movRR32(X64_R10, X64_R10);
            this.storeGprVal(ra, dst, X64_R10);
          }
          return;
        }
        if (ex == CAST_SEXT) {
          this.loadGprVal(ra, srcV, X64_R10);
          if (srcSz == 1) enc.movsxRR8_64(X64_R10, X64_R10);
          else if (srcSz == 2) enc.movsxRR16_64(X64_R10, X64_R10);
          else if (srcSz == 4) enc.movsxdRR32_64(X64_R10, X64_R10);
          this.storeGprVal(ra, dst, X64_R10);
          return;
        }
        if (ex == CAST_ZEXT || ex == CAST_PTRTOINT || ex == CAST_INTTOPTR) {
          this.loadGprVal(ra, srcV, X64_R10);
          if (srcSz == 1) enc.movzxRR8_32(X64_R10, X64_R10);
          else if (srcSz == 2) enc.movzxRR16_32(X64_R10, X64_R10);
          else if (srcSz == 4) enc.movRR32(X64_R10, X64_R10);
          this.storeGprVal(ra, dst, X64_R10);
          return;
        }
        if (ex == CAST_TRUNC) {
          this.loadGprVal(ra, srcV, X64_R10);
          if (ty == 1 || mod.tyKind[ty] == MIR_TY_BOOL) enc.andRI32(X64_R10, 1);
          else if (dstSz == 1) enc.movzxRR8_32(X64_R10, X64_R10);
          else if (dstSz == 2) enc.movzxRR16_32(X64_R10, X64_R10);
          else if (dstSz == 4) enc.movRR32(X64_R10, X64_R10);
          this.storeGprVal(ra, dst, X64_R10);
          return;
        }
        if (ex == CAST_SITOFP) {
          this.loadGprVal(ra, srcV, X64_R10);
          if (srcSz == 1) enc.movsxRR8_64(X64_R10, X64_R10);
          else if (srcSz == 2) enc.movsxRR16_64(X64_R10, X64_R10);
          else if (srcSz == 4) enc.movsxdRR32_64(X64_R10, X64_R10);
          if (isF32) enc.cvtsi2ssXR64(X64_XMM14, X64_R10);
          else enc.cvtsi2sdXR64(X64_XMM14, X64_R10);
          this.storeXmmVal(ra, fn, dst, X64_XMM14);
          return;
        }
        if (ex == CAST_UITOFP) {
          this.loadGprVal(ra, srcV, X64_R10);
          if (srcSz <= 4) {
            if (srcSz == 1) enc.movzxRR8_32(X64_R10, X64_R10);
            else if (srcSz == 2) enc.movzxRR16_32(X64_R10, X64_R10);
            else enc.movRR32(X64_R10, X64_R10);
            if (isF32) enc.cvtsi2ssXR64(X64_XMM14, X64_R10);
            else enc.cvtsi2sdXR64(X64_XMM14, X64_R10);
          } else {
            // Exact u64 -> f64 / f32 conversion
            let hiLbl = enc.newLabel();
            let endLbl = enc.newLabel();
            enc.testRR64(X64_R10, X64_R10);
            enc.jccLabel(X64_CC_S, hiLbl);
            if (isF32) enc.cvtsi2ssXR64(X64_XMM14, X64_R10);
            else enc.cvtsi2sdXR64(X64_XMM14, X64_R10);
            enc.jmpLabel(endLbl);
            enc.bindLabel(hiLbl);
            enc.movRR64(X64_R11, X64_R10);
            enc.shrRI64(X64_R10, 1);
            enc.andRI32(X64_R11, 1);
            enc.orRR64(X64_R10, X64_R11);
            if (isF32) { enc.cvtsi2ssXR64(X64_XMM14, X64_R10); enc.addssXX(X64_XMM14, X64_XMM14); }
            else { enc.cvtsi2sdXR64(X64_XMM14, X64_R10); enc.addsdXX(X64_XMM14, X64_XMM14); }
            enc.bindLabel(endLbl);
          }
          this.storeXmmVal(ra, fn, dst, X64_XMM14);
          return;
        }
        if (ex == CAST_FPTOSI) {
          this.loadXmmVal(ra, fn, srcV, X64_XMM14);
          let srcF32 = x64IsF32(mod, srcTy);
          if (is64) {
            if (srcF32) enc.cvttss2siRX64(X64_R10, X64_XMM14);
            else enc.cvttsd2siRX64(X64_R10, X64_XMM14);
          } else {
            if (srcF32) enc.cvttss2siRX32(X64_R10, X64_XMM14);
            else enc.cvttsd2siRX32(X64_R10, X64_XMM14);
          }
          this.storeGprVal(ra, dst, X64_R10);
          return;
        }
        if (ex == CAST_FPTOUI) {
          this.loadXmmVal(ra, fn, srcV, X64_XMM14);
          let srcF32 = x64IsF32(mod, srcTy);
          if (!is64) {
            if (srcF32) enc.cvttss2siRX64(X64_R10, X64_XMM14);
            else enc.cvttsd2siRX64(X64_R10, X64_XMM14);
            enc.movRR32(X64_R10, X64_R10);
          } else {
            // u64: if x >= 2^63 subtract 2^63, convert, set MSB
            if (srcF32) {
              enc.movRI32(X64_R11, 0x5f000000); // 2^63 as f32
              enc.movdXR(X64_XMM15, X64_R11);
              let smallLbl = enc.newLabel();
              let endLbl = enc.newLabel();
              enc.ucomissXX(X64_XMM14, X64_XMM15);
              enc.jccLabel(X64_CC_B, smallLbl);
              enc.subssXX(X64_XMM14, X64_XMM15);
              enc.cvttss2siRX64(X64_R10, X64_XMM14);
              enc.movRI64(X64_R11, (-9223372036854775807 as i64) - (1 as i64));
              enc.xorRR64(X64_R10, X64_R11);
              enc.jmpLabel(endLbl);
              enc.bindLabel(smallLbl);
              enc.cvttss2siRX64(X64_R10, X64_XMM14);
              enc.bindLabel(endLbl);
            } else {
              enc.movRI64(X64_R11, 0x43e0000000000000 as i64); // 2^63 as f64
              enc.movqXR(X64_XMM15, X64_R11);
              let smallLbl = enc.newLabel();
              let endLbl = enc.newLabel();
              enc.ucomisdXX(X64_XMM14, X64_XMM15);
              enc.jccLabel(X64_CC_B, smallLbl);
              enc.subsdXX(X64_XMM14, X64_XMM15);
              enc.cvttsd2siRX64(X64_R10, X64_XMM14);
              enc.movRI64(X64_R11, (-9223372036854775807 as i64) - (1 as i64));
              enc.xorRR64(X64_R10, X64_R11);
              enc.jmpLabel(endLbl);
              enc.bindLabel(smallLbl);
              enc.cvttsd2siRX64(X64_R10, X64_XMM14);
              enc.bindLabel(endLbl);
            }
          }
          this.storeGprVal(ra, dst, X64_R10);
          return;
        }
        if (ex == CAST_FPEXT) {
          this.loadXmmVal(ra, fn, srcV, X64_XMM14);
          enc.cvtss2sdXX(X64_XMM14, X64_XMM14);
          this.storeXmmVal(ra, fn, dst, X64_XMM14);
          return;
        }
        if (ex == CAST_FPTRUNC) {
          this.loadXmmVal(ra, fn, srcV, X64_XMM14);
          enc.cvtsd2ssXX(X64_XMM14, X64_XMM14);
          this.storeXmmVal(ra, fn, dst, X64_XMM14);
          return;
        }
        this.fail("unknown cast kind" as u8*);
        return;
      }

      // ─── Stack Slots, Linear Memory & Globals ──────────────────────────────
      case MIR_OP_STACK_SLOT: {
        if (dst >= 0 && dst < ra.valCount && ra.slotPromoted[dst] != 0u8) {
          enc.xorRR32(X64_R10, X64_R10);
          enc.movMR64(X64_RBP, -ra.slotFrameOff[dst], X64_R10);
          return;
        }
        let pTy = fn.valTy[dst];
        let eTy = mod.tyElem[pTy] if (pTy >= 0 && pTy < mod.tyCount && mod.tyKind[pTy] == MIR_TY_PTR) else TY_MIR_I32;
        let sz = ex if ex > 0 else x64ByteSize(mod, eTy);
        let aligned = (sz + 15) & ~15 if sz >= 16 else ((sz + 7) & ~7);
        if (aligned < 8) aligned = 8;

        if (imm == (2 as i64) || imm == (4 as i64)) {
          // Bump-heap allocation (atomic when module uses threads)
          if (this.usesThreads) {
            enc.leaRipSym(X64_RAX, this.symBump, 0 as i64);
            enc.xorRR32(X64_RCX, X64_RCX);
            enc.movRI32(X64_R10, aligned);
            enc.lockXaddMR32(X64_RAX, X64_RCX, X64_R10);
          } else {
            enc.movLoadRipSym32(X64_R10, this.symBump, 0 as i64);
            enc.movRR32(X64_R11, X64_R10);
            enc.addRI32(X64_R11, aligned);
            enc.movStoreRipSym32(this.symBump, 0 as i64, X64_R11);
          }
          this.emitZeroMemConst(X64_R10, aligned);
          this.storeGprVal(ra, dst, X64_R10);
        } else if (imm == (3 as i64) && this.curUsesShadow) {
          // Return-slot allocation at caller's saved __ms_sp (matching c23-mir.ms).
          // Advances saved __ms_sp so epilogue restore keeps this return slot live!
          // CRITICAL: do NOT zero in the saved-sp branch (it may alias the source struct being copied!).
          let bumpLbl = enc.newLabel();
          let spOkLbl = enc.newLabel();
          let zeroDoneLbl = enc.newLabel();
          enc.movRM32(X64_R10, X64_RBP, -this.curSavedSpOff);
          enc.movRR32(X64_R11, X64_R10);
          enc.addRI32(X64_R11, aligned);
          this.emitLoadSpLimit(X64_RAX);
          enc.cmpRR32(X64_R11, X64_RAX);
          enc.jccLabel(X64_CC_A, bumpLbl);
          enc.movMR32(X64_RBP, -this.curSavedSpOff, X64_R11);
          this.emitLoadSp(X64_RAX);
          enc.cmpRR32(X64_RAX, X64_R11);
          enc.jccLabel(X64_CC_AE, spOkLbl);
          this.emitStoreSp(X64_R11);
          enc.bindLabel(spOkLbl);
          enc.jmpLabel(zeroDoneLbl);
          enc.bindLabel(bumpLbl);
          if (this.usesThreads) {
            enc.leaRipSym(X64_RAX, this.symBump, 0 as i64);
            enc.xorRR32(X64_RCX, X64_RCX);
            enc.movRI32(X64_R10, aligned);
            enc.lockXaddMR32(X64_RAX, X64_RCX, X64_R10);
          } else {
            enc.movLoadRipSym32(X64_R10, this.symBump, 0 as i64);
            enc.movRR32(X64_R11, X64_R10);
            enc.addRI32(X64_R11, aligned);
            enc.movStoreRipSym32(this.symBump, 0 as i64, X64_R11);
          }
          this.emitZeroMemConst(X64_R10, aligned);
          enc.bindLabel(zeroDoneLbl);
          this.storeGprVal(ra, dst, X64_R10);
        } else {
          // Shadow stack allocation (with bump fallback for imm == 3)
          this.emitLoadSp(X64_R10);
          enc.movRR32(X64_R11, X64_R10);
          enc.addRI32(X64_R11, aligned);
          let okLbl = enc.newLabel();
          this.emitLoadSpLimit(X64_RAX);
          enc.cmpRR32(X64_R11, X64_RAX);
          enc.jccLabel(X64_CC_BE, okLbl);
          if (imm == (3 as i64)) {
            if (this.usesThreads) {
              enc.leaRipSym(X64_RAX, this.symBump, 0 as i64);
              enc.xorRR32(X64_RCX, X64_RCX);
              enc.movRI32(X64_R10, aligned);
              enc.lockXaddMR32(X64_RAX, X64_RCX, X64_R10);
            } else {
              enc.movLoadRipSym32(X64_R10, this.symBump, 0 as i64);
              enc.movRR32(X64_R11, X64_R10);
              enc.addRI32(X64_R11, aligned);
              enc.movStoreRipSym32(this.symBump, 0 as i64, X64_R11);
            }
            this.emitZeroMemConst(X64_R10, aligned);
            let doneLbl = enc.newLabel();
            enc.jmpLabel(doneLbl);
            enc.bindLabel(okLbl);
            this.emitStoreSp(X64_R11);
            enc.bindLabel(doneLbl);
            this.storeGprVal(ra, dst, X64_R10);
            return;
          }
          enc.jmpLabel(this.trapLbl);
          enc.bindLabel(okLbl);
          this.emitStoreSp(X64_R11);
          this.emitZeroMemConst(X64_R10, aligned);
          this.storeGprVal(ra, dst, X64_R10);
        }
        return;
      }

      case MIR_OP_STACK_LOAD: {
        let sv = fn.argPool[ast];
        if (sv >= 0 && sv < ra.valCount && ra.slotPromoted[sv] != 0u8) {
          let off = ra.slotFrameOff[sv];
          if (mirTypeIsFloat(mod, ty)) {
            if (isF32) enc.movssXM(X64_XMM14, X64_RBP, -off);
            else enc.movsdXM(X64_XMM14, X64_RBP, -off);
            this.storeXmmVal(ra, fn, dst, X64_XMM14);
          } else {
            let sz = x64ByteSize(mod, ty);
            let sg = x64IsSigned(mod, ty);
            if (sz == 1) {
              if (sg) enc.movsxRM8_64(X64_R10, X64_RBP, -off);
              else enc.movzxRM8_32(X64_R10, X64_RBP, -off);
            } else if (sz == 2) {
              if (sg) enc.movsxRM16_64(X64_R10, X64_RBP, -off);
              else enc.movzxRM16_32(X64_R10, X64_RBP, -off);
            } else if (sz == 8) {
              enc.movRM64(X64_R10, X64_RBP, -off);
            } else {
              if (sg) enc.movsxdRM32_64(X64_R10, X64_RBP, -off);
              else enc.movRM32(X64_R10, X64_RBP, -off);
            }
            this.storeGprVal(ra, dst, X64_R10);
          }
          return;
        }
        this.loadGprVal(ra, sv, X64_R10);
        this.zextPtrReg(X64_R10);
        this.emitTypedMemLoad(ty, X64_R11, X64_XMM14, X64_R15, X64_R10);
        if (x64IsVec(mod, ty)) this.storeVecVal(ra, dst, X64_XMM14);
        else if (mirTypeIsFloat(mod, ty)) this.storeXmmVal(ra, fn, dst, X64_XMM14);
        else this.storeGprVal(ra, dst, X64_R11);
        return;
      }

      case MIR_OP_STACK_STORE: {
        let sv = fn.argPool[ast];
        let vv = fn.argPool[ast + 1];
        let vTy = fn.valTy[vv];
        if (sv >= 0 && sv < ra.valCount && ra.slotPromoted[sv] != 0u8) {
          let off = ra.slotFrameOff[sv];
          if (mirTypeIsFloat(mod, vTy)) {
            this.loadXmmVal(ra, fn, vv, X64_XMM14);
            if (x64IsF32(mod, vTy)) enc.movssMX(X64_RBP, -off, X64_XMM14);
            else enc.movsdMX(X64_RBP, -off, X64_XMM14);
          } else {
            this.loadGprVal(ra, vv, X64_R10);
            let sz = x64ByteSize(mod, vTy);
            if (sz == 1) enc.movMR8(X64_RBP, -off, X64_R10);
            else if (sz == 2) enc.movMR16(X64_RBP, -off, X64_R10);
            else if (sz == 8) enc.movMR64(X64_RBP, -off, X64_R10);
            else enc.movMR32(X64_RBP, -off, X64_R10);
          }
          return;
        }
        this.loadGprVal(ra, sv, X64_R10);
        this.zextPtrReg(X64_R10);
        if (x64IsVec(mod, vTy)) {
          this.loadVecVal(ra, vv, X64_XMM14);
          this.emitTypedMemStore(vTy, X64_R15, X64_R10, X64_R11, X64_XMM14);
        } else if (mirTypeIsFloat(mod, vTy)) {
          this.loadXmmVal(ra, fn, vv, X64_XMM14);
          this.emitTypedMemStore(vTy, X64_R15, X64_R10, X64_R11, X64_XMM14);
        } else {
          this.loadGprVal(ra, vv, X64_R11);
          this.emitTypedMemStore(vTy, X64_R15, X64_R10, X64_R11, X64_XMM14);
        }
        return;
      }

      case MIR_OP_LOAD: {
        this.loadGprVal(ra, fn.argPool[ast], X64_R10);
        this.zextPtrReg(X64_R10);
        this.emitTypedMemLoad(ty, X64_R11, X64_XMM14, X64_R15, X64_R10);
        if (x64IsVec(mod, ty)) this.storeVecVal(ra, dst, X64_XMM14);
        else if (mirTypeIsFloat(mod, ty)) this.storeXmmVal(ra, fn, dst, X64_XMM14);
        else this.storeGprVal(ra, dst, X64_R11);
        return;
      }

      case MIR_OP_STORE: {
        let vv = fn.argPool[ast + 1];
        let vTy = fn.valTy[vv];
        this.loadGprVal(ra, fn.argPool[ast], X64_R10);
        this.zextPtrReg(X64_R10);
        if (x64IsVec(mod, vTy)) {
          this.loadVecVal(ra, vv, X64_XMM14);
          this.emitTypedMemStore(vTy, X64_R15, X64_R10, X64_R11, X64_XMM14);
        } else if (mirTypeIsFloat(mod, vTy)) {
          this.loadXmmVal(ra, fn, vv, X64_XMM14);
          this.emitTypedMemStore(vTy, X64_R15, X64_R10, X64_R11, X64_XMM14);
        } else {
          this.loadGprVal(ra, vv, X64_R11);
          this.emitTypedMemStore(vTy, X64_R15, X64_R10, X64_R11, X64_XMM14);
        }
        return;
      }

      case MIR_OP_ND_LOAD: {
        this.loadGprVal(ra, fn.argPool[ast], X64_R10);
        if (ac >= 2) {
          let esz = x64ByteSize(mod, ty);
          this.loadGprVal(ra, fn.argPool[ast + 1], X64_R11);
          if (esz > 1) enc.imulRRI32(X64_R11, X64_R11, esz);
          enc.addRR32(X64_R10, X64_R11);
        }
        this.zextPtrReg(X64_R10);
        this.emitTypedMemLoad(ty, X64_R11, X64_XMM14, X64_R15, X64_R10);
        if (x64IsVec(mod, ty)) this.storeVecVal(ra, dst, X64_XMM14);
        else if (mirTypeIsFloat(mod, ty)) this.storeXmmVal(ra, fn, dst, X64_XMM14);
        else this.storeGprVal(ra, dst, X64_R11);
        return;
      }

      case MIR_OP_ND_STORE: {
        if (ac < 2) return;
        let vv = fn.argPool[ast + ac - 1];
        let vTy = fn.valTy[vv];
        this.loadGprVal(ra, fn.argPool[ast], X64_R10);
        if (ac >= 3) {
          let esz = x64ByteSize(mod, vTy);
          this.loadGprVal(ra, fn.argPool[ast + 1], X64_R11);
          if (esz > 1) enc.imulRRI32(X64_R11, X64_R11, esz);
          enc.addRR32(X64_R10, X64_R11);
        }
        this.zextPtrReg(X64_R10);
        if (x64IsVec(mod, vTy)) {
          this.loadVecVal(ra, vv, X64_XMM14);
          this.emitTypedMemStore(vTy, X64_R15, X64_R10, X64_R11, X64_XMM14);
        } else if (mirTypeIsFloat(mod, vTy)) {
          this.loadXmmVal(ra, fn, vv, X64_XMM14);
          this.emitTypedMemStore(vTy, X64_R15, X64_R10, X64_R11, X64_XMM14);
        } else {
          this.loadGprVal(ra, vv, X64_R11);
          this.emitTypedMemStore(vTy, X64_R15, X64_R10, X64_R11, X64_XMM14);
        }
        return;
      }

      case MIR_OP_FIELD_ADDR: {
        this.loadGprVal(ra, fn.argPool[ast], X64_R10);
        enc.addRI32(X64_R10, ex);
        this.storeGprVal(ra, dst, X64_R10);
        return;
      }

      case MIR_OP_INDEX_ADDR: {
        this.loadGprVal(ra, fn.argPool[ast], X64_R10);
        this.loadGprVal(ra, fn.argPool[ast + 1], X64_R11);
        enc.imulRRI32(X64_R11, X64_R11, ex);
        enc.addRR32(X64_R10, X64_R11);
        this.storeGprVal(ra, dst, X64_R10);
        return;
      }

      case MIR_OP_GLOBAL_LOAD: {
        if (ex < 0 || ex >= mod.globalCount) { this.fail("global index out of bounds" as u8*); return; }
        let gSym = this.symGlobal[ex];
        if (isF32) {
          enc.movssLoadRipSym(X64_XMM14, gSym, 0 as i64);
          this.storeXmmVal(ra, fn, dst, X64_XMM14);
        } else if (x64IsF64(mod, ty)) {
          enc.movsdLoadRipSym(X64_XMM14, gSym, 0 as i64);
          this.storeXmmVal(ra, fn, dst, X64_XMM14);
        } else if (is64) {
          enc.movLoadRipSym64(X64_R10, gSym, 0 as i64);
          this.storeGprVal(ra, dst, X64_R10);
        } else {
          enc.movLoadRipSym32(X64_R10, gSym, 0 as i64);
          this.storeGprVal(ra, dst, X64_R10);
        }
        return;
      }

      case MIR_OP_GLOBAL_STORE: {
        if (ex < 0 || ex >= mod.globalCount) { this.fail("global index out of bounds" as u8*); return; }
        let gSym = this.symGlobal[ex];
        let vv = fn.argPool[ast];
        let vTy = fn.valTy[vv];
        if (x64IsF32(mod, vTy)) {
          this.loadXmmVal(ra, fn, vv, X64_XMM14);
          enc.movssStoreRipSym(gSym, 0 as i64, X64_XMM14);
        } else if (x64IsF64(mod, vTy)) {
          this.loadXmmVal(ra, fn, vv, X64_XMM14);
          enc.movsdStoreRipSym(gSym, 0 as i64, X64_XMM14);
        } else if (x64IsI64(mod, vTy)) {
          this.loadGprVal(ra, vv, X64_R10);
          enc.movStoreRipSym64(gSym, 0 as i64, X64_R10);
        } else {
          this.loadGprVal(ra, vv, X64_R10);
          enc.movStoreRipSym32(gSym, 0 as i64, X64_R10);
        }
        return;
      }

      case MIR_OP_GLOBAL_ADDR: {
        if (ex < 0 || ex >= mod.globalCount) { this.fail("global index out of bounds" as u8*); return; }
        // Direct global offset relative to __ms_mem is not meaningful; emit RIP address as i64
        enc.leaRipSym(X64_R10, this.symGlobal[ex], 0 as i64);
        this.storeGprVal(ra, dst, X64_R10);
        return;
      }

      case MIR_OP_MEM_COPY: {
        // Overlap-safe memmove on [r15 + dst], [r15 + src], len (parallel-copy avoids RDI/RSI aliasing)
        this.pc.reset();
        let dV = fn.argPool[ast];
        let sV = fn.argPool[ast + 1];
        let lV = fn.argPool[ast + 2];
        this.pc.add(LOC_GPR, X64_RDI, ra.valLocKind[dV], ra.valLocIdx[dV], false);
        this.pc.add(LOC_GPR, X64_RSI, ra.valLocKind[sV], ra.valLocIdx[sV], false);
        this.pc.add(LOC_GPR, X64_RCX, ra.valLocKind[lV], ra.valLocIdx[lV], false);
        this.pc.emit(enc, ra.parCopyTmpOff);
        this.zextPtrReg(X64_RDI);
        this.zextPtrReg(X64_RSI);
        enc.movRR32(X64_RCX, X64_RCX);
        let doneLbl = enc.newLabel();
        let fwdLbl = enc.newLabel();
        enc.testRR32(X64_RCX, X64_RCX);
        enc.jccLabel(X64_CC_E, doneLbl);
        enc.addRR64(X64_RDI, X64_R15);
        enc.addRR64(X64_RSI, X64_R15);
        enc.cmpRR64(X64_RDI, X64_RSI);
        enc.jccLabel(X64_CC_BE, fwdLbl);
        enc.leaRMSIB(X64_R10, X64_RSI, X64_RCX, 0, 0);
        enc.cmpRR64(X64_RDI, X64_R10);
        enc.jccLabel(X64_CC_AE, fwdLbl);
        // Backwards copy
        enc.leaRMSIB(X64_RDI, X64_RDI, X64_RCX, 0, -1);
        enc.leaRMSIB(X64_RSI, X64_RSI, X64_RCX, 0, -1);
        enc.std();
        enc.repMovsb();
        enc.cld();
        enc.jmpLabel(doneLbl);
        // Forward copy
        enc.bindLabel(fwdLbl);
        enc.cld();
        enc.repMovsb();
        enc.bindLabel(doneLbl);
        return;
      }

      case MIR_OP_MEM_FILL: {
        this.pc.reset();
        let dV = fn.argPool[ast];
        let valV = fn.argPool[ast + 1];
        let lV = fn.argPool[ast + 2];
        this.pc.add(LOC_GPR, X64_RDI, ra.valLocKind[dV], ra.valLocIdx[dV], false);
        this.pc.add(LOC_GPR, X64_RAX, ra.valLocKind[valV], ra.valLocIdx[valV], false);
        this.pc.add(LOC_GPR, X64_RCX, ra.valLocKind[lV], ra.valLocIdx[lV], false);
        this.pc.emit(enc, ra.parCopyTmpOff);
        this.zextPtrReg(X64_RDI);
        enc.movRR32(X64_RCX, X64_RCX);
        enc.addRR64(X64_RDI, X64_R15);
        enc.cld();
        enc.repStosb();
        return;
      }

      case MIR_OP_MEM_ZEROIZE: {
        this.pc.reset();
        let dV = fn.argPool[ast];
        let lV = fn.argPool[ast + 1];
        this.pc.add(LOC_GPR, X64_RDI, ra.valLocKind[dV], ra.valLocIdx[dV], false);
        this.pc.add(LOC_GPR, X64_RCX, ra.valLocKind[lV], ra.valLocIdx[lV], false);
        this.pc.emit(enc, ra.parCopyTmpOff);
        this.zextPtrReg(X64_RDI);
        enc.movRR32(X64_RCX, X64_RCX);
        enc.addRR64(X64_RDI, X64_R15);
        enc.xorRR32(X64_RAX, X64_RAX);
        enc.cld();
        enc.repStosb();
        return;
      }

      case MIR_OP_MEM_GROW: {
        // Dynamic contiguous heap growth via sys_mprotect(PROT_READ|PROT_WRITE)
        // on the PROT_NONE virtual reservation. Linear-memory base R15 never moves!
        this.loadGprVal(ra, fn.argPool[ast], X64_RDX); // delta pages
        enc.movLoadRipSym32(X64_RAX, this.symMemPages, 0 as i64); // oldPages
        let failLbl = enc.newLabel();
        let doneLbl = enc.newLabel();
        let zeroOkLbl = enc.newLabel();
        enc.testRR32(X64_RDX, X64_RDX);
        enc.jccLabel(X64_CC_E, zeroOkLbl);
        enc.jccLabel(X64_CC_S, failLbl);
        // newPages = oldPages + delta; check unsigned overflow and <= __ms_mem_max_pages
        enc.movRR32(X64_RSI, X64_RAX);
        enc.addRR32(X64_RSI, X64_RDX);
        enc.cmpRR32(X64_RSI, X64_RAX);
        enc.jccLabel(X64_CC_B, failLbl);
        enc.movLoadRipSym32(X64_RDI, this.symMemMaxPages, 0 as i64);
        enc.cmpRR32(X64_RSI, X64_RDI);
        enc.jccLabel(X64_CC_A, failLbl);
        // Save oldPages (RAX) and newPages (RSI) across syscall
        enc.movMR32(X64_RBP, -ra.parCopyTmpOff, X64_RAX);
        enc.movMR32(X64_RBP, -(ra.parCopyTmpOff - 4), X64_RSI);
        // mprotect(R15 + (oldPages << 16), delta << 16, PROT_RW)
        enc.movRR32(X64_RDI, X64_RAX);
        enc.shlRI64(X64_RDI, 16);
        enc.addRR64(X64_RDI, X64_R15);
        enc.movRR32(X64_RSI, X64_RDX);
        enc.shlRI64(X64_RSI, 16);
        enc.movRI32(X64_RDX, PROT_RW);
        enc.movRI32(X64_RAX, SYS_MPROTECT);
        enc.syscall();
        enc.testRR32(X64_RAX, X64_RAX);
        enc.jccLabel(X64_CC_NE, failLbl);
        // Commit newPages, return oldPages
        enc.movRM32(X64_RSI, X64_RBP, -(ra.parCopyTmpOff - 4));
        enc.movStoreRipSym32(this.symMemPages, 0 as i64, X64_RSI);
        enc.movRM32(X64_RAX, X64_RBP, -ra.parCopyTmpOff);
        enc.jmpLabel(doneLbl);
        enc.bindLabel(failLbl);
        enc.movRI32(X64_RAX, -1);
        enc.bindLabel(zeroOkLbl);
        enc.bindLabel(doneLbl);
        this.storeGprVal(ra, dst, X64_RAX);
        return;
      }

      // ─── Calls ─────────────────────────────────────────────────────────────
      case MIR_OP_CALL: {
        this.emitCallArgsAndCall(ra, fn, ast, ac, ty, dst, false, ex, -1);
        return;
      }
      case MIR_OP_CALL_INDIRECT: {
        this.emitCallArgsAndCall(ra, fn, ast + 1, ac - 1, ty, dst, true, -1, fn.argPool[ast]);
        return;
      }

      // ─── Atomics & Fence ───────────────────────────────────────────────────
      case MIR_OP_FENCE: {
        enc.mfence();
        return;
      }
      case MIR_OP_ATOMIC_LOAD: {
        this.loadGprVal(ra, fn.argPool[ast], X64_R10);
        this.zextPtrReg(X64_R10);
        this.emitTypedMemLoad(ty, X64_R11, X64_XMM14, X64_R15, X64_R10);
        this.storeGprVal(ra, dst, X64_R11);
        return;
      }
      case MIR_OP_ATOMIC_STORE: {
        let vv = fn.argPool[ast + 1];
        this.loadGprVal(ra, fn.argPool[ast], X64_R10);
        this.zextPtrReg(X64_R10);
        this.loadGprVal(ra, vv, X64_R11);
        this.emitTypedMemStore(fn.valTy[vv], X64_R15, X64_R10, X64_R11, X64_XMM14);
        enc.mfence();
        return;
      }
      case MIR_OP_ATOMIC_CAS: {
        this.loadGprVal(ra, fn.argPool[ast], X64_R10);
        this.zextPtrReg(X64_R10);
        this.loadGprVal(ra, fn.argPool[ast + 1], X64_RAX);
        this.loadGprVal(ra, fn.argPool[ast + 2], X64_R11);
        if (is64) enc.lockCmpxchgMR64(X64_R15, X64_R10, X64_R11);
        else enc.lockCmpxchgMR32(X64_R15, X64_R10, X64_R11);
        this.storeGprVal(ra, dst, X64_RAX);
        return;
      }
      case MIR_OP_ATOMIC_RMW: {
        this.loadGprVal(ra, fn.argPool[ast], X64_R10);
        this.zextPtrReg(X64_R10);
        this.loadGprVal(ra, fn.argPool[ast + 1], X64_R11);
        if (ex == BUILTIN_ATOMIC_XCHG) {
          if (is64) enc.xchgMR64(X64_R15, X64_R10, X64_R11);
          else enc.xchgMR32(X64_R15, X64_R10, X64_R11);
          this.storeGprVal(ra, dst, X64_R11);
        } else if (ex == BUILTIN_ATOMIC_SUB) {
          if (is64) { enc.negR64(X64_R11); enc.lockXaddMR64(X64_R15, X64_R10, X64_R11); }
          else { enc.negR32(X64_R11); enc.lockXaddMR32(X64_R15, X64_R10, X64_R11); }
          this.storeGprVal(ra, dst, X64_R11);
        } else if (
          ex == BUILTIN_ATOMIC_AND || ex == BUILTIN_ATOMIC_OR || ex == BUILTIN_ATOMIC_XOR ||
          ex == BUILTIN_ATOMIC_MIN || ex == BUILTIN_ATOMIC_MAX
        ) {
          let loopLbl = enc.newLabel();
          if (is64) enc.movRM64SIB(X64_RAX, X64_R15, X64_R10, 0, 0);
          else enc.movRM32SIB(X64_RAX, X64_R15, X64_R10, 0, 0);
          enc.bindLabel(loopLbl);
          enc.movRR64(X64_RCX, X64_RAX);
          if (ex == BUILTIN_ATOMIC_AND) {
            if (is64) enc.andRR64(X64_RCX, X64_R11); else enc.andRR32(X64_RCX, X64_R11);
          } else if (ex == BUILTIN_ATOMIC_OR) {
            if (is64) enc.orRR64(X64_RCX, X64_R11); else enc.orRR32(X64_RCX, X64_R11);
          } else if (ex == BUILTIN_ATOMIC_XOR) {
            if (is64) enc.xorRR64(X64_RCX, X64_R11); else enc.xorRR32(X64_RCX, X64_R11);
          } else if (ex == BUILTIN_ATOMIC_MIN) {
            if (is64) { enc.cmpRR64(X64_R11, X64_RAX); enc.cmovccRR64(X64_CC_L, X64_RCX, X64_R11); }
            else { enc.cmpRR32(X64_R11, X64_RAX); enc.cmovccRR32(X64_CC_L, X64_RCX, X64_R11); }
          } else {
            if (is64) { enc.cmpRR64(X64_R11, X64_RAX); enc.cmovccRR64(X64_CC_G, X64_RCX, X64_R11); }
            else { enc.cmpRR32(X64_R11, X64_RAX); enc.cmovccRR32(X64_CC_G, X64_RCX, X64_R11); }
          }
          if (is64) enc.lockCmpxchgMR64(X64_R15, X64_R10, X64_RCX);
          else enc.lockCmpxchgMR32(X64_R15, X64_R10, X64_RCX);
          enc.jccLabel(X64_CC_NE, loopLbl);
          this.storeGprVal(ra, dst, X64_RAX);
        } else {
          // Default: atomic add
          if (is64) enc.lockXaddMR64(X64_R15, X64_R10, X64_R11);
          else enc.lockXaddMR32(X64_R15, X64_R10, X64_R11);
          this.storeGprVal(ra, dst, X64_R11);
        }
        return;
      }

      // ─── 128-bit SIMD Vector Ops ───────────────────────────────────────────
      case MIR_OP_VEC_OP: {
        this.emitVecOp(ra, fn, ex, ty, dst, ast, ac, imm);
        return;
      }

      // ─── Builtins ──────────────────────────────────────────────────────────
      case MIR_OP_BUILTIN: {
        this.emitBuiltin(ra, fn, ex, ty, dst, ast, ac);
        return;
      }

      default: {
        this.failOp(op);
        return;
      }
    }
  }

  // Exact WASM/IEEE NaN-propagating & signed-zero-preserving vector/scalar min/max:
  //   min(a,b) = (min(a,b) | min(b,a)) | cmpunord(a,b)
  //   max(a,b) = (max(a,b) & max(b,a)) | cmpunord(a,b)
  // Expects `a` in XMM14, `b` in XMM15; result in XMM14. Uses vecTmpOff & parCopyTmpOff.
  private emitVecFloatMinMax(ra: X64FuncAlloc, isF64: bool, isMax: bool): void {
    let enc = this.enc;
    enc.movdquMX(X64_RBP, -ra.parCopyTmpOff, X64_XMM14); // save a
    enc.movdquMX(X64_RBP, -ra.vecTmpOff, X64_XMM15);    // save b
    // r1 = min/max(a, b) -> XMM14
    if (isF64) {
      if (isMax) enc.maxpdXX(X64_XMM14, X64_XMM15); else enc.minpdXX(X64_XMM14, X64_XMM15);
    } else {
      if (isMax) enc.maxpsXX(X64_XMM14, X64_XMM15); else enc.minpsXX(X64_XMM14, X64_XMM15);
    }
    // Load b into XMM15, wait: save r1 into stack? No, combine after computing r2:
    // Swap: save r1 at parCopyTmpOff? Need a & b still. Use hardware stack (sub rsp, 16)!
    enc.subRI64(X64_RSP, 16);
    enc.movdquMX(X64_RSP, 0, X64_XMM14);                // [rsp] = r1
    // r2 = min/max(b, a) -> XMM15
    enc.movdquXM(X64_XMM15, X64_RBP, -ra.vecTmpOff);    // b
    enc.movdquXM(X64_XMM14, X64_RBP, -ra.parCopyTmpOff); // a
    if (isF64) {
      if (isMax) enc.maxpdXX(X64_XMM15, X64_XMM14); else enc.minpdXX(X64_XMM15, X64_XMM14);
    } else {
      if (isMax) enc.maxpsXX(X64_XMM15, X64_XMM14); else enc.minpsXX(X64_XMM15, X64_XMM14);
    }
    // Combine r1 and r2 in XMM15
    enc.movdquXM(X64_XMM14, X64_RSP, 0);                // r1
    if (isF64) {
      if (isMax) enc.andpdXX(X64_XMM15, X64_XMM14); else enc.orpdXX(X64_XMM15, X64_XMM14);
    } else {
      if (isMax) enc.andpsXX(X64_XMM15, X64_XMM14); else enc.orpsXX(X64_XMM15, X64_XMM14);
    }
    enc.addRI64(X64_RSP, 16);
    // nanMask = cmpunord(a, b) (predicate 3)
    enc.movdquXM(X64_XMM14, X64_RBP, -ra.parCopyTmpOff); // a
    enc.movdquMX(X64_RBP, -ra.parCopyTmpOff, X64_XMM15); // save combined
    enc.movdquXM(X64_XMM15, X64_RBP, -ra.vecTmpOff);     // b
    if (isF64) enc.cmppdXXI(X64_XMM14, X64_XMM15, 3);
    else enc.cmppsXXI(X64_XMM14, X64_XMM15, 3);
    enc.movdquXM(X64_XMM15, X64_RBP, -ra.parCopyTmpOff); // combined
    enc.porXX(X64_XMM14, X64_XMM15);
  }

  private emitVecFloatCmp128(isF64: bool, sub: i32): void {
    let enc = this.enc;
    if (sub == VEC_CMP_EQ) {
      if (isF64) enc.cmppdXXI(X64_XMM14, X64_XMM15, 0);
      else enc.cmppsXXI(X64_XMM14, X64_XMM15, 0);
    } else if (sub == VEC_CMP_NE) {
      if (isF64) enc.cmppdXXI(X64_XMM14, X64_XMM15, 4);
      else enc.cmppsXXI(X64_XMM14, X64_XMM15, 4);
    } else if (sub == VEC_CMP_LT) {
      if (isF64) enc.cmppdXXI(X64_XMM14, X64_XMM15, 1);
      else enc.cmppsXXI(X64_XMM14, X64_XMM15, 1);
    } else if (sub == VEC_CMP_LE) {
      if (isF64) enc.cmppdXXI(X64_XMM14, X64_XMM15, 2);
      else enc.cmppsXXI(X64_XMM14, X64_XMM15, 2);
    } else if (sub == VEC_CMP_GT) {
      // Ordered a > b === b < a
      if (isF64) enc.cmppdXXI(X64_XMM15, X64_XMM14, 1);
      else enc.cmppsXXI(X64_XMM15, X64_XMM14, 1);
      enc.movdquXX(X64_XMM14, X64_XMM15);
    } else {
      // Ordered a >= b === b <= a
      if (isF64) enc.cmppdXXI(X64_XMM15, X64_XMM14, 2);
      else enc.cmppsXXI(X64_XMM15, X64_XMM14, 2);
      enc.movdquXX(X64_XMM14, X64_XMM15);
    }
  }

  private emitVecFloatCmp256(isF64: bool, sub: i32): void {
    let enc = this.enc;
    if (sub == VEC_CMP_EQ) {
      if (isF64) enc.vcmppdYYYI(X64_XMM14, X64_XMM14, X64_XMM15, 0);
      else enc.vcmppsYYYI(X64_XMM14, X64_XMM14, X64_XMM15, 0);
    } else if (sub == VEC_CMP_NE) {
      if (isF64) enc.vcmppdYYYI(X64_XMM14, X64_XMM14, X64_XMM15, 4);
      else enc.vcmppsYYYI(X64_XMM14, X64_XMM14, X64_XMM15, 4);
    } else if (sub == VEC_CMP_LT) {
      if (isF64) enc.vcmppdYYYI(X64_XMM14, X64_XMM14, X64_XMM15, 1);
      else enc.vcmppsYYYI(X64_XMM14, X64_XMM14, X64_XMM15, 1);
    } else if (sub == VEC_CMP_LE) {
      if (isF64) enc.vcmppdYYYI(X64_XMM14, X64_XMM14, X64_XMM15, 2);
      else enc.vcmppsYYYI(X64_XMM14, X64_XMM14, X64_XMM15, 2);
    } else if (sub == VEC_CMP_GT) {
      if (isF64) enc.vcmppdYYYI(X64_XMM14, X64_XMM15, X64_XMM14, 1);
      else enc.vcmppsYYYI(X64_XMM14, X64_XMM15, X64_XMM14, 1);
    } else {
      if (isF64) enc.vcmppdYYYI(X64_XMM14, X64_XMM15, X64_XMM14, 2);
      else enc.vcmppsYYYI(X64_XMM14, X64_XMM15, X64_XMM14, 2);
    }
  }

  private emitVecIntCmpBase(ra: X64FuncAlloc, vTy: i32, is256: bool, sub: i32): void {
    let enc = this.enc;
    if (sub == VEC_CMP_EQ || sub == VEC_CMP_NE) {
      if (is256) enc.vpcmpeqdYYY(X64_XMM14, X64_XMM14, X64_XMM15);
      else if (vTy == TY_MIR_I8X16) enc.pcmpeqbXX(X64_XMM14, X64_XMM15);
      else if (vTy == TY_MIR_I16X8) enc.pcmpeqwXX(X64_XMM14, X64_XMM15);
      else if (vTy == TY_MIR_I64X2) enc.pcmpeqqXX(X64_XMM14, X64_XMM15);
      else enc.pcmpeqdXX(X64_XMM14, X64_XMM15);
      if (sub == VEC_CMP_NE) {
        if (is256) {
          enc.vpcmpeqdYYY(X64_XMM15, X64_XMM15, X64_XMM15);
          enc.vpxorYYY(X64_XMM14, X64_XMM14, X64_XMM15);
        } else {
          enc.pcmpeqdXX(X64_XMM15, X64_XMM15);
          enc.pxorXX(X64_XMM14, X64_XMM15);
        }
      }
      return;
    }
    // For u32x4 ordered comparisons, bias both sides by 0x80000000 so signed pcmpgtd gives unsigned order.
    if (vTy == TY_MIR_U32X4) {
      enc.movdquMX(X64_RBP, -ra.vecTmpOff, X64_XMM15);
      enc.movRI32(X64_R10, -2147483648);
      enc.movdXR(X64_XMM15, X64_R10);
      enc.pshufdXXI(X64_XMM15, X64_XMM15, 0);
      enc.pxorXX(X64_XMM14, X64_XMM15);
      enc.movdquMX(X64_RBP, -ra.parCopyTmpOff, X64_XMM14);
      enc.movdquXM(X64_XMM14, X64_RBP, -ra.vecTmpOff);
      enc.pxorXX(X64_XMM14, X64_XMM15);
      enc.movdquXX(X64_XMM15, X64_XMM14);
      enc.movdquXM(X64_XMM14, X64_RBP, -ra.parCopyTmpOff);
    }
    let needInvert = sub == VEC_CMP_LE || sub == VEC_CMP_GE;
    let swapAB = sub == VEC_CMP_LT || sub == VEC_CMP_GE;
    if (swapAB) {
      if (is256) {
        enc.vmovdquMY(X64_RBP, -ra.vecTmpOff, X64_XMM14);
        enc.vmovdquYY(X64_XMM14, X64_XMM15);
        enc.vmovdquYM(X64_XMM15, X64_RBP, -ra.vecTmpOff);
      } else {
        enc.movdquMX(X64_RBP, -ra.vecTmpOff, X64_XMM14);
        enc.movdquXX(X64_XMM14, X64_XMM15);
        enc.movdquXM(X64_XMM15, X64_RBP, -ra.vecTmpOff);
      }
    }
    if (is256) enc.vpcmpgtdYYY(X64_XMM14, X64_XMM14, X64_XMM15);
    else if (vTy == TY_MIR_I8X16) enc.pcmpgtbXX(X64_XMM14, X64_XMM15);
    else if (vTy == TY_MIR_I16X8) enc.pcmpgtwXX(X64_XMM14, X64_XMM15);
    else if (vTy == TY_MIR_I64X2) enc.pcmpgtqXX(X64_XMM14, X64_XMM15);
    else enc.pcmpgtdXX(X64_XMM14, X64_XMM15);
    if (needInvert) {
      if (is256) {
        enc.vpcmpeqdYYY(X64_XMM15, X64_XMM15, X64_XMM15);
        enc.vpxorYYY(X64_XMM14, X64_XMM14, X64_XMM15);
      } else {
        enc.pcmpeqdXX(X64_XMM15, X64_XMM15);
        enc.pxorXX(X64_XMM14, X64_XMM15);
      }
    }
  }

  private emitVecI64Mul128(ra: X64FuncAlloc): void {
    let enc = this.enc;
    // Exact 64-bit wrapping multiply for 2 lanes via scalar imul on [rbp - vecTmpOff] / [rbp - parCopyTmpOff].
    enc.movdquMX(X64_RBP, -ra.vecTmpOff, X64_XMM14);
    enc.movdquMX(X64_RBP, -ra.parCopyTmpOff, X64_XMM15);
    for (let l = 0; l < 2; l += 1) {
      enc.movRM64(X64_R10, X64_RBP, -ra.vecTmpOff + l * 8);
      enc.movRM64(X64_R11, X64_RBP, -ra.parCopyTmpOff + l * 8);
      enc.imulRR64(X64_R10, X64_R11);
      enc.movMR64(X64_RBP, -ra.vecTmpOff + l * 8, X64_R10);
    }
    enc.movdquXM(X64_XMM14, X64_RBP, -ra.vecTmpOff);
  }

  private emitVecI64MinMax128(ra: X64FuncAlloc, isMax: bool): void {
    let enc = this.enc;
    enc.movdquMX(X64_RBP, -ra.vecTmpOff, X64_XMM14);
    enc.movdquMX(X64_RBP, -ra.parCopyTmpOff, X64_XMM15);
    for (let l = 0; l < 2; l += 1) {
      enc.movRM64(X64_R10, X64_RBP, -ra.vecTmpOff + l * 8);
      enc.movRM64(X64_R11, X64_RBP, -ra.parCopyTmpOff + l * 8);
      enc.cmpRR64(X64_R10, X64_R11);
      enc.cmovccRR64(X64_CC_G if isMax else X64_CC_L, X64_R11, X64_R10);
      enc.movMR64(X64_RBP, -ra.vecTmpOff + l * 8, X64_R11);
    }
    enc.movdquXM(X64_XMM14, X64_RBP, -ra.vecTmpOff);
  }

  private emitVecHRed128(ra: X64FuncAlloc, vTy: i32, sub: i32, dst: i32, fn: MirFunc): void {
    let enc = this.enc;
    let isSum = sub == VEC_HADD;
    let isMax = sub == VEC_HMAX;
    if (vTy == TY_MIR_F64X2) {
      enc.movhlpsXX(X64_XMM15, X64_XMM14);
      if (isSum) enc.addsdXX(X64_XMM14, X64_XMM15);
      else this.emitVecFloatMinMax(ra, true, isMax);
      this.storeXmmVal(ra, fn, dst, X64_XMM14);
      return;
    }
    if (vTy == TY_MIR_F32X4) {
      if (isSum) {
        enc.haddpsXX(X64_XMM14, X64_XMM14);
        enc.haddpsXX(X64_XMM14, X64_XMM14);
      } else {
        enc.pshufdXXI(X64_XMM15, X64_XMM14, 0xee);
        this.emitVecFloatMinMax(ra, false, isMax);
        enc.pshufdXXI(X64_XMM15, X64_XMM14, 0x55);
        this.emitVecFloatMinMax(ra, false, isMax);
      }
      this.storeXmmVal(ra, fn, dst, X64_XMM14);
      return;
    }
    if (vTy == TY_MIR_I64X2) {
      enc.movdquXX(X64_XMM15, X64_XMM14);
      enc.psrldqXXI(X64_XMM15, 8);
      if (isSum) enc.paddqXX(X64_XMM14, X64_XMM15);
      else this.emitVecI64MinMax128(ra, isMax);
      enc.movqRX(X64_R10, X64_XMM14);
      this.storeGprVal(ra, dst, X64_R10);
      return;
    }
    if (vTy == TY_MIR_I8X16) {
      enc.movdquXX(X64_XMM15, X64_XMM14); enc.psrldqXXI(X64_XMM15, 8);
      if (isSum) enc.paddbXX(X64_XMM14, X64_XMM15); else if (isMax) enc.pmaxsbXX(X64_XMM14, X64_XMM15); else enc.pminsbXX(X64_XMM14, X64_XMM15);
      enc.movdquXX(X64_XMM15, X64_XMM14); enc.psrldqXXI(X64_XMM15, 4);
      if (isSum) enc.paddbXX(X64_XMM14, X64_XMM15); else if (isMax) enc.pmaxsbXX(X64_XMM14, X64_XMM15); else enc.pminsbXX(X64_XMM14, X64_XMM15);
      enc.movdquXX(X64_XMM15, X64_XMM14); enc.psrldqXXI(X64_XMM15, 2);
      if (isSum) enc.paddbXX(X64_XMM14, X64_XMM15); else if (isMax) enc.pmaxsbXX(X64_XMM14, X64_XMM15); else enc.pminsbXX(X64_XMM14, X64_XMM15);
      enc.movdquXX(X64_XMM15, X64_XMM14); enc.psrldqXXI(X64_XMM15, 1);
      if (isSum) enc.paddbXX(X64_XMM14, X64_XMM15); else if (isMax) enc.pmaxsbXX(X64_XMM14, X64_XMM15); else enc.pminsbXX(X64_XMM14, X64_XMM15);
      enc.movdRX(X64_R10, X64_XMM14);
      enc.movsxRR8_64(X64_R10, X64_R10);
      this.storeGprVal(ra, dst, X64_R10);
      return;
    }
    if (vTy == TY_MIR_I16X8) {
      enc.movdquXX(X64_XMM15, X64_XMM14); enc.psrldqXXI(X64_XMM15, 8);
      if (isSum) enc.paddwXX(X64_XMM14, X64_XMM15); else if (isMax) enc.pmaxswXX(X64_XMM14, X64_XMM15); else enc.pminswXX(X64_XMM14, X64_XMM15);
      enc.movdquXX(X64_XMM15, X64_XMM14); enc.psrldqXXI(X64_XMM15, 4);
      if (isSum) enc.paddwXX(X64_XMM14, X64_XMM15); else if (isMax) enc.pmaxswXX(X64_XMM14, X64_XMM15); else enc.pminswXX(X64_XMM14, X64_XMM15);
      enc.movdquXX(X64_XMM15, X64_XMM14); enc.psrldqXXI(X64_XMM15, 2);
      if (isSum) enc.paddwXX(X64_XMM14, X64_XMM15); else if (isMax) enc.pmaxswXX(X64_XMM14, X64_XMM15); else enc.pminswXX(X64_XMM14, X64_XMM15);
      enc.movdRX(X64_R10, X64_XMM14);
      enc.movsxRR16_64(X64_R10, X64_R10);
      this.storeGprVal(ra, dst, X64_R10);
      return;
    }
    // i32x4 / u32x4
    let isU32 = vTy == TY_MIR_U32X4;
    enc.pshufdXXI(X64_XMM15, X64_XMM14, 0xee);
    if (isSum) enc.padddXX(X64_XMM14, X64_XMM15);
    else if (isU32) { if (isMax) enc.pmaxudXX(X64_XMM14, X64_XMM15); else enc.pminudXX(X64_XMM14, X64_XMM15); }
    else { if (isMax) enc.pmaxsdXX(X64_XMM14, X64_XMM15); else enc.pminsdXX(X64_XMM14, X64_XMM15); }
    enc.pshufdXXI(X64_XMM15, X64_XMM14, 0x55);
    if (isSum) enc.padddXX(X64_XMM14, X64_XMM15);
    else if (isU32) { if (isMax) enc.pmaxudXX(X64_XMM14, X64_XMM15); else enc.pminudXX(X64_XMM14, X64_XMM15); }
    else { if (isMax) enc.pmaxsdXX(X64_XMM14, X64_XMM15); else enc.pminsdXX(X64_XMM14, X64_XMM15); }
    enc.movdRX(X64_R10, X64_XMM14);
    this.storeGprVal(ra, dst, X64_R10);
  }

  private emitVecOp(ra: X64FuncAlloc, fn: MirFunc, sub: i32, ty: i32, dst: i32, ast: i32, ac: i32, imm: i64): void {
    let enc = this.enc;
    let mod = this.mod;
    let hasDst = dst >= 0 && !x64IsVoid(mod, ty);

    if ((sub == VEC_LOAD_128 || sub == VEC_LOAD_256) && ac >= 1 && hasDst) {
      let is256 = sub == VEC_LOAD_256 || mirTypeIsVec256(mod, ty);
      this.loadGprVal(ra, fn.argPool[ast], X64_R10);
      this.zextPtrReg(X64_R10);
      if (is256) enc.vmovdquYMSIB(X64_XMM14, X64_R15, X64_R10, 0, 0);
      else enc.movdquXMSIB(X64_XMM14, X64_R15, X64_R10, 0, 0);
      this.storeVecVal(ra, dst, X64_XMM14);
      return;
    }
    if ((sub == VEC_STORE_128 || sub == VEC_STORE_256) && ac >= 2) {
      let valV = fn.argPool[ast + 1];
      let is256 = sub == VEC_STORE_256 || mirTypeIsVec256(mod, fn.valTy[valV]);
      this.loadGprVal(ra, fn.argPool[ast], X64_R10);
      this.zextPtrReg(X64_R10);
      this.loadVecVal(ra, valV, X64_XMM14);
      if (is256) enc.vmovdquMYSIB(X64_R15, X64_R10, 0, 0, X64_XMM14);
      else enc.movdquMXSIB(X64_R15, X64_R10, 0, 0, X64_XMM14);
      return;
    }
    if (sub == VEC_SPLAT && ac >= 1 && hasDst) {
      let srcV = fn.argPool[ast];
      if (ty == TY_MIR_F64X4) {
        this.loadXmmVal(ra, fn, srcV, X64_XMM14);
        enc.vbroadcastsdYX(X64_XMM14, X64_XMM14);
      } else if (ty == TY_MIR_F32X8) {
        this.loadXmmVal(ra, fn, srcV, X64_XMM14);
        enc.vbroadcastssYX(X64_XMM14, X64_XMM14);
      } else if (ty == TY_MIR_I32X8) {
        this.loadGprVal(ra, srcV, X64_R10);
        enc.movdXR(X64_XMM14, X64_R10);
        enc.vpbroadcastdYX(X64_XMM14, X64_XMM14);
      } else if (ty == TY_MIR_F64X2) {
        this.loadXmmVal(ra, fn, srcV, X64_XMM14);
        enc.movlhpsXX(X64_XMM14, X64_XMM14);
      } else if (ty == TY_MIR_F32X4) {
        this.loadXmmVal(ra, fn, srcV, X64_XMM14);
        enc.shufpsXXI(X64_XMM14, X64_XMM14, 0);
      } else if (ty == TY_MIR_I64X2) {
        this.loadGprVal(ra, srcV, X64_R10);
        enc.movqXR(X64_XMM14, X64_R10);
        enc.punpcklqdqXX(X64_XMM14, X64_XMM14);
      } else if (ty == TY_MIR_I8X16) {
        this.loadGprVal(ra, srcV, X64_R10);
        enc.movdXR(X64_XMM14, X64_R10);
        enc.punpcklbwXX(X64_XMM14, X64_XMM14);
        enc.punpcklwdXX(X64_XMM14, X64_XMM14);
        enc.pshufdXXI(X64_XMM14, X64_XMM14, 0);
      } else if (ty == TY_MIR_I16X8) {
        this.loadGprVal(ra, srcV, X64_R10);
        enc.movdXR(X64_XMM14, X64_R10);
        enc.punpcklwdXX(X64_XMM14, X64_XMM14);
        enc.pshufdXXI(X64_XMM14, X64_XMM14, 0);
      } else {
        this.loadGprVal(ra, srcV, X64_R10);
        enc.movdXR(X64_XMM14, X64_R10);
        enc.pshufdXXI(X64_XMM14, X64_XMM14, 0);
      }
      this.storeVecVal(ra, dst, X64_XMM14);
      return;
    }
    if (
      (sub == VEC_ADD || sub == VEC_SUB || sub == VEC_MUL || sub == VEC_DIV ||
       sub == VEC_MIN || sub == VEC_MAX || sub == VEC_AND || sub == VEC_OR || sub == VEC_XOR) &&
      ac >= 2 && hasDst
    ) {
      let is256 = mirTypeIsVec256(mod, ty);
      this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);
      this.loadVecVal(ra, fn.argPool[ast + 1], X64_XMM15);
      if (sub == VEC_AND || sub == VEC_OR || sub == VEC_XOR) {
        if (is256) {
          if (sub == VEC_AND) enc.vpandYYY(X64_XMM14, X64_XMM14, X64_XMM15);
          else if (sub == VEC_OR) enc.vporYYY(X64_XMM14, X64_XMM14, X64_XMM15);
          else enc.vpxorYYY(X64_XMM14, X64_XMM14, X64_XMM15);
        } else {
          if (sub == VEC_AND) enc.pandXX(X64_XMM14, X64_XMM15);
          else if (sub == VEC_OR) enc.porXX(X64_XMM14, X64_XMM15);
          else enc.pxorXX(X64_XMM14, X64_XMM15);
        }
      } else if (ty == TY_MIR_F32X8) {
        if (sub == VEC_ADD) enc.vaddpsYYY(X64_XMM14, X64_XMM14, X64_XMM15);
        else if (sub == VEC_SUB) enc.vsubpsYYY(X64_XMM14, X64_XMM14, X64_XMM15);
        else if (sub == VEC_MUL) enc.vmulpsYYY(X64_XMM14, X64_XMM14, X64_XMM15);
        else if (sub == VEC_DIV) enc.vdivpsYYY(X64_XMM14, X64_XMM14, X64_XMM15);
        else if (sub == VEC_MIN) enc.vminpsYYY(X64_XMM14, X64_XMM14, X64_XMM15);
        else enc.vmaxpsYYY(X64_XMM14, X64_XMM14, X64_XMM15);
      } else if (ty == TY_MIR_F64X4) {
        if (sub == VEC_ADD) enc.vaddpdYYY(X64_XMM14, X64_XMM14, X64_XMM15);
        else if (sub == VEC_SUB) enc.vsubpdYYY(X64_XMM14, X64_XMM14, X64_XMM15);
        else if (sub == VEC_MUL) enc.vmulpdYYY(X64_XMM14, X64_XMM14, X64_XMM15);
        else if (sub == VEC_DIV) enc.vdivpdYYY(X64_XMM14, X64_XMM14, X64_XMM15);
        else if (sub == VEC_MIN) enc.vminpdYYY(X64_XMM14, X64_XMM14, X64_XMM15);
        else enc.vmaxpdYYY(X64_XMM14, X64_XMM14, X64_XMM15);
      } else if (ty == TY_MIR_I32X8) {
        if (sub == VEC_ADD) enc.vpadddYYY(X64_XMM14, X64_XMM14, X64_XMM15);
        else if (sub == VEC_SUB) enc.vpsubdYYY(X64_XMM14, X64_XMM14, X64_XMM15);
        else if (sub == VEC_MUL) enc.vpmulldYYY(X64_XMM14, X64_XMM14, X64_XMM15);
        else if (sub == VEC_MIN) enc.vpminsdYYY(X64_XMM14, X64_XMM14, X64_XMM15);
        else enc.vpmaxsdYYY(X64_XMM14, X64_XMM14, X64_XMM15);
      } else if (ty == TY_MIR_F32X4) {
        if (sub == VEC_ADD) enc.addpsXX(X64_XMM14, X64_XMM15);
        else if (sub == VEC_SUB) enc.subpsXX(X64_XMM14, X64_XMM15);
        else if (sub == VEC_MUL) enc.mulpsXX(X64_XMM14, X64_XMM15);
        else if (sub == VEC_DIV) enc.divpsXX(X64_XMM14, X64_XMM15);
        else this.emitVecFloatMinMax(ra, false, sub == VEC_MAX);
      } else if (ty == TY_MIR_F64X2) {
        if (sub == VEC_ADD) enc.addpdXX(X64_XMM14, X64_XMM15);
        else if (sub == VEC_SUB) enc.subpdXX(X64_XMM14, X64_XMM15);
        else if (sub == VEC_MUL) enc.mulpdXX(X64_XMM14, X64_XMM15);
        else if (sub == VEC_DIV) enc.divpdXX(X64_XMM14, X64_XMM15);
        else this.emitVecFloatMinMax(ra, true, sub == VEC_MAX);
      } else if (ty == TY_MIR_I8X16) {
        if (sub == VEC_ADD) enc.paddbXX(X64_XMM14, X64_XMM15);
        else if (sub == VEC_SUB) enc.psubbXX(X64_XMM14, X64_XMM15);
        else if (sub == VEC_MIN) enc.pminsbXX(X64_XMM14, X64_XMM15);
        else if (sub == VEC_MAX) enc.pmaxsbXX(X64_XMM14, X64_XMM15);
        else if (sub == VEC_MUL) {
          enc.movdquMX(X64_RBP, -ra.vecTmpOff, X64_XMM14);
          enc.movdquMX(X64_RBP, -ra.parCopyTmpOff, X64_XMM15);
          for (let l = 0; l < 16; l += 1) {
            enc.movsxRM8_64(X64_R10, X64_RBP, -ra.vecTmpOff + l);
            enc.movsxRM8_64(X64_R11, X64_RBP, -ra.parCopyTmpOff + l);
            enc.imulRR64(X64_R10, X64_R11);
            enc.movMR8(X64_RBP, -ra.vecTmpOff + l, X64_R10);
          }
          enc.movdquXM(X64_XMM14, X64_RBP, -ra.vecTmpOff);
        }
      } else if (ty == TY_MIR_I16X8) {
        if (sub == VEC_ADD) enc.paddwXX(X64_XMM14, X64_XMM15);
        else if (sub == VEC_SUB) enc.psubwXX(X64_XMM14, X64_XMM15);
        else if (sub == VEC_MUL) enc.pmullwXX(X64_XMM14, X64_XMM15);
        else if (sub == VEC_MIN) enc.pminswXX(X64_XMM14, X64_XMM15);
        else if (sub == VEC_MAX) enc.pmaxswXX(X64_XMM14, X64_XMM15);
      } else if (ty == TY_MIR_I64X2) {
        if (sub == VEC_ADD) enc.paddqXX(X64_XMM14, X64_XMM15);
        else if (sub == VEC_SUB) enc.psubqXX(X64_XMM14, X64_XMM15);
        else if (sub == VEC_MUL) this.emitVecI64Mul128(ra);
        else this.emitVecI64MinMax128(ra, sub == VEC_MAX);
      } else if (ty == TY_MIR_U32X4) {
        if (sub == VEC_ADD) enc.padddXX(X64_XMM14, X64_XMM15);
        else if (sub == VEC_SUB) enc.psubdXX(X64_XMM14, X64_XMM15);
        else if (sub == VEC_MUL) enc.pmulldXX(X64_XMM14, X64_XMM15);
        else if (sub == VEC_MIN) enc.pminudXX(X64_XMM14, X64_XMM15);
        else enc.pmaxudXX(X64_XMM14, X64_XMM15);
      } else {
        if (sub == VEC_ADD) enc.padddXX(X64_XMM14, X64_XMM15);
        else if (sub == VEC_SUB) enc.psubdXX(X64_XMM14, X64_XMM15);
        else if (sub == VEC_MUL) enc.pmulldXX(X64_XMM14, X64_XMM15);
        else if (sub == VEC_MIN) enc.pminsdXX(X64_XMM14, X64_XMM15);
        else enc.pmaxsdXX(X64_XMM14, X64_XMM15);
      }
      this.storeVecVal(ra, dst, X64_XMM14);
      return;
    }
    if (sub == VEC_FMA && ac >= 3 && hasDst) {
      if (ty == TY_MIR_F32X8 || ty == TY_MIR_F64X4) {
        // Save XMM13 (may hold a live SSA value), load c -> vecTmpOff, a -> XMM14, b -> XMM15, c -> XMM13.
        enc.vmovdquMY(X64_RBP, -ra.parCopyTmpOff, X64_XMM13);
        this.loadVecVal(ra, fn.argPool[ast + 2], X64_XMM14);
        enc.vmovdquMY(X64_RBP, -ra.vecTmpOff, X64_XMM14);
        this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);
        this.loadVecVal(ra, fn.argPool[ast + 1], X64_XMM15);
        enc.vmovdquYM(X64_XMM13, X64_RBP, -ra.vecTmpOff);
        if (ty == TY_MIR_F32X8) enc.vfmadd231psYYY(X64_XMM13, X64_XMM14, X64_XMM15);
        else enc.vfmadd231pdYYY(X64_XMM13, X64_XMM14, X64_XMM15);
        enc.vmovdquYY(X64_XMM14, X64_XMM13);
        enc.vmovdquYM(X64_XMM13, X64_RBP, -ra.parCopyTmpOff);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);
      this.loadVecVal(ra, fn.argPool[ast + 1], X64_XMM15);
      if (ty == TY_MIR_F32X4) enc.mulpsXX(X64_XMM14, X64_XMM15);
      else enc.mulpdXX(X64_XMM14, X64_XMM15);
      this.loadVecVal(ra, fn.argPool[ast + 2], X64_XMM15);
      if (ty == TY_MIR_F32X4) enc.addpsXX(X64_XMM14, X64_XMM15);
      else enc.addpdXX(X64_XMM14, X64_XMM15);
      this.storeVecVal(ra, dst, X64_XMM14);
      return;
    }
    if (sub >= VEC_CMP_LT && sub <= VEC_CMP_NE && ac >= 2 && hasDst) {
      let aV = fn.argPool[ast];
      let bV = fn.argPool[ast + 1];
      let vTy = fn.valTy[aV];
      let is256 = mirTypeIsVec256(mod, vTy);
      this.loadVecVal(ra, aV, X64_XMM14);
      this.loadVecVal(ra, bV, X64_XMM15);
      if (vTy == TY_MIR_F32X8 || vTy == TY_MIR_F64X4) {
        this.emitVecFloatCmp256(vTy == TY_MIR_F64X4, sub);
      } else if (vTy == TY_MIR_F32X4 || vTy == TY_MIR_F64X2) {
        this.emitVecFloatCmp128(vTy == TY_MIR_F64X2, sub);
      } else {
        this.emitVecIntCmpBase(ra, vTy, is256, sub);
      }
      this.storeVecVal(ra, dst, X64_XMM14);
      return;
    }
    if (sub == VEC_SELECT && ac >= 3 && hasDst) {
      let is256 = mirTypeIsVec256(mod, ty);
      if (is256) {
        enc.vmovdquMY(X64_RBP, -ra.parCopyTmpOff, X64_XMM13);
        this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);
        enc.vmovdquMY(X64_RBP, -ra.vecTmpOff, X64_XMM14);
        this.loadVecVal(ra, fn.argPool[ast + 1], X64_XMM14); // true
        this.loadVecVal(ra, fn.argPool[ast + 2], X64_XMM15); // false
        enc.vmovdquYM(X64_XMM13, X64_RBP, -ra.vecTmpOff);   // mask
        if (ty == TY_MIR_F64X4) enc.vblendvpdYYYY(X64_XMM14, X64_XMM15, X64_XMM14, X64_XMM13);
        else enc.vblendvpsYYYY(X64_XMM14, X64_XMM15, X64_XMM14, X64_XMM13);
        enc.vmovdquYM(X64_XMM13, X64_RBP, -ra.parCopyTmpOff);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      // Branchless SSE2 bitwise select: (true & mask) | (false & ~mask) without touching XMM0!
      this.loadVecVal(ra, fn.argPool[ast], X64_XMM15);     // mask
      this.loadVecVal(ra, fn.argPool[ast + 1], X64_XMM14); // true
      enc.pandXX(X64_XMM14, X64_XMM15);
      enc.movdquMX(X64_RBP, -ra.vecTmpOff, X64_XMM14);     // true & mask
      this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);     // mask
      this.loadVecVal(ra, fn.argPool[ast + 2], X64_XMM15); // false
      enc.pandnXX(X64_XMM14, X64_XMM15);                   // ~mask & false
      enc.movdquXM(X64_XMM15, X64_RBP, -ra.vecTmpOff);
      enc.porXX(X64_XMM14, X64_XMM15);
      this.storeVecVal(ra, dst, X64_XMM14);
      return;
    }
    if ((sub == VEC_HADD || sub == VEC_HMIN || sub == VEC_HMAX) && ac >= 1 && hasDst) {
      let srcV = fn.argPool[ast];
      let vTy = fn.valTy[srcV];
      this.loadVecVal(ra, srcV, X64_XMM14);
      if (vTy == TY_MIR_F32X8) {
        enc.vextractf128XYI(X64_XMM15, X64_XMM14, 1);
        if (sub == VEC_HADD) enc.addpsXX(X64_XMM14, X64_XMM15);
        else this.emitVecFloatMinMax(ra, false, sub == VEC_HMAX);
        this.emitVecHRed128(ra, TY_MIR_F32X4, sub, dst, fn);
      } else if (vTy == TY_MIR_F64X4) {
        enc.vextractf128XYI(X64_XMM15, X64_XMM14, 1);
        if (sub == VEC_HADD) enc.addpdXX(X64_XMM14, X64_XMM15);
        else this.emitVecFloatMinMax(ra, true, sub == VEC_HMAX);
        this.emitVecHRed128(ra, TY_MIR_F64X2, sub, dst, fn);
      } else if (vTy == TY_MIR_I32X8) {
        enc.vextracti128XYI(X64_XMM15, X64_XMM14, 1);
        if (sub == VEC_HADD) enc.padddXX(X64_XMM14, X64_XMM15);
        else if (sub == VEC_HMAX) enc.pmaxsdXX(X64_XMM14, X64_XMM15);
        else enc.pminsdXX(X64_XMM14, X64_XMM15);
        this.emitVecHRed128(ra, TY_MIR_I32X4, sub, dst, fn);
      } else {
        this.emitVecHRed128(ra, vTy, sub, dst, fn);
      }
      return;
    }
    if (sub == VEC_EXTRACT && ac >= 1 && hasDst) {
      let srcV = fn.argPool[ast];
      let vTy = fn.valTy[srcV];
      let is256 = mirTypeIsVec256(mod, vTy);
      let laneMask = 15 if vTy == TY_MIR_I8X16 else (7 if (vTy == TY_MIR_I16X8 || vTy == TY_MIR_F32X8 || vTy == TY_MIR_I32X8) else (1 if (vTy == TY_MIR_F64X2 || vTy == TY_MIR_I64X2) else 3));
      let lane = (imm as i32) & laneMask;
      this.loadVecVal(ra, srcV, X64_XMM14);
      if (is256) {
        let half = 2 if vTy == TY_MIR_F64X4 else 4;
        if (lane >= half) {
          if (vTy == TY_MIR_I32X8) enc.vextracti128XYI(X64_XMM14, X64_XMM14, 1);
          else enc.vextractf128XYI(X64_XMM14, X64_XMM14, 1);
          lane = lane - half;
        }
        if (vTy == TY_MIR_F64X4) {
          if (lane == 1) enc.shufpdXXI(X64_XMM14, X64_XMM14, 1);
          this.storeXmmVal(ra, fn, dst, X64_XMM14);
        } else if (vTy == TY_MIR_F32X8) {
          if (lane != 0) enc.pshufdXXI(X64_XMM14, X64_XMM14, lane);
          this.storeXmmVal(ra, fn, dst, X64_XMM14);
        } else {
          enc.pextrdRXI(X64_R10, X64_XMM14, lane);
          this.storeGprVal(ra, dst, X64_R10);
        }
        return;
      }
      if (vTy == TY_MIR_F64X2) {
        if (lane == 1) enc.shufpdXXI(X64_XMM14, X64_XMM14, 1);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
      } else if (vTy == TY_MIR_F32X4) {
        if (lane != 0) enc.pshufdXXI(X64_XMM14, X64_XMM14, lane);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
      } else if (vTy == TY_MIR_I64X2) {
        enc.pextrqRXI(X64_R10, X64_XMM14, lane);
        this.storeGprVal(ra, dst, X64_R10);
      } else if (vTy == TY_MIR_I8X16) {
        enc.pextrbRXI(X64_R10, X64_XMM14, lane);
        enc.movsxRR8_64(X64_R10, X64_R10);
        this.storeGprVal(ra, dst, X64_R10);
      } else if (vTy == TY_MIR_I16X8) {
        enc.pextrwRXI(X64_R10, X64_XMM14, lane);
        enc.movsxRR16_64(X64_R10, X64_R10);
        this.storeGprVal(ra, dst, X64_R10);
      } else {
        enc.pextrdRXI(X64_R10, X64_XMM14, lane);
        this.storeGprVal(ra, dst, X64_R10);
      }
      return;
    }
    if (sub == VEC_MASKED_LOAD && ac >= 2 && hasDst) {
      let is256 = mirTypeIsVec256(mod, ty);
      let is64L = ty == TY_MIR_F64X2 || ty == TY_MIR_F64X4 || ty == TY_MIR_I64X2;
      let esz = 1 if ty == TY_MIR_I8X16 else (2 if ty == TY_MIR_I16X8 else (8 if is64L else 4));
      let lanes = (32 if is256 else 16) / esz;
      if (is256) {
        enc.vpxorYYY(X64_XMM14, X64_XMM14, X64_XMM14);
        enc.vmovdquMY(X64_RBP, -ra.vecTmpOff, X64_XMM14);
      } else {
        enc.pxorXX(X64_XMM14, X64_XMM14);
        enc.movdquMX(X64_RBP, -ra.vecTmpOff, X64_XMM14);
      }
      this.loadGprVal(ra, fn.argPool[ast], X64_R10);
      this.zextPtrReg(X64_R10);
      this.loadGprVal(ra, fn.argPool[ast + 1], X64_R11);
      let doneLbl = enc.newLabel();
      for (let l = 0; l < lanes; l += 1) {
        enc.cmpRI32(X64_R11, l);
        enc.jccLabel(X64_CC_LE, doneLbl);
        if (esz == 8) {
          enc.movRM64SIB(X64_RAX, X64_R15, X64_R10, 0, l * esz);
          enc.movMR64(X64_RBP, -ra.vecTmpOff + l * esz, X64_RAX);
        } else if (esz == 2) {
          enc.movzxRM16_32SIB(X64_RAX, X64_R15, X64_R10, 0, l * esz);
          enc.movMR16(X64_RBP, -ra.vecTmpOff + l * esz, X64_RAX);
        } else if (esz == 1) {
          enc.movzxRM8_32SIB(X64_RAX, X64_R15, X64_R10, 0, l * esz);
          enc.movMR8(X64_RBP, -ra.vecTmpOff + l * esz, X64_RAX);
        } else {
          enc.movRM32SIB(X64_RAX, X64_R15, X64_R10, 0, l * esz);
          enc.movMR32(X64_RBP, -ra.vecTmpOff + l * esz, X64_RAX);
        }
      }
      enc.bindLabel(doneLbl);
      if (is256) enc.vmovdquYM(X64_XMM14, X64_RBP, -ra.vecTmpOff);
      else enc.movdquXM(X64_XMM14, X64_RBP, -ra.vecTmpOff);
      this.storeVecVal(ra, dst, X64_XMM14);
      return;
    }
    if (sub == VEC_MASKED_STORE && ac >= 3) {
      let vTy = fn.valTy[fn.argPool[ast + 1]];
      let is256 = mirTypeIsVec256(mod, vTy);
      let is64L = vTy == TY_MIR_F64X2 || vTy == TY_MIR_F64X4 || vTy == TY_MIR_I64X2;
      let esz = 1 if vTy == TY_MIR_I8X16 else (2 if vTy == TY_MIR_I16X8 else (8 if is64L else 4));
      let lanes = (32 if is256 else 16) / esz;
      this.loadVecVal(ra, fn.argPool[ast + 1], X64_XMM14);
      if (is256) enc.vmovdquMY(X64_RBP, -ra.vecTmpOff, X64_XMM14);
      else enc.movdquMX(X64_RBP, -ra.vecTmpOff, X64_XMM14);
      this.loadGprVal(ra, fn.argPool[ast], X64_R10);
      this.zextPtrReg(X64_R10);
      this.loadGprVal(ra, fn.argPool[ast + 2], X64_R11);
      let doneLbl = enc.newLabel();
      for (let l = 0; l < lanes; l += 1) {
        enc.cmpRI32(X64_R11, l);
        enc.jccLabel(X64_CC_LE, doneLbl);
        if (esz == 8) {
          enc.movRM64(X64_RAX, X64_RBP, -ra.vecTmpOff + l * esz);
          enc.movMR64SIB(X64_R15, X64_R10, 0, l * esz, X64_RAX);
        } else if (esz == 2) {
          enc.movzxRM16_32(X64_RAX, X64_RBP, -ra.vecTmpOff + l * esz);
          enc.movMR16SIB(X64_R15, X64_R10, 0, l * esz, X64_RAX);
        } else if (esz == 1) {
          enc.movzxRM8_32(X64_RAX, X64_RBP, -ra.vecTmpOff + l * esz);
          enc.movMR8SIB(X64_R15, X64_R10, 0, l * esz, X64_RAX);
        } else {
          enc.movRM32(X64_RAX, X64_RBP, -ra.vecTmpOff + l * esz);
          enc.movMR32SIB(X64_R15, X64_R10, 0, l * esz, X64_RAX);
        }
      }
      enc.bindLabel(doneLbl);
      return;
    }
    if (hasDst) {
      if (mirTypeIsVec256(mod, ty)) enc.vpxorYYY(X64_XMM14, X64_XMM14, X64_XMM14);
      else enc.pxorXX(X64_XMM14, X64_XMM14);
      this.storeVecVal(ra, dst, X64_XMM14);
    }
  }

  private emitBuiltin(ra: X64FuncAlloc, fn: MirFunc, id: i32, ty: i32, dst: i32, ast: i32, ac: i32): void {
    let enc = this.enc;
    let mod = this.mod;
    let hasDst = dst >= 0 && !x64IsVoid(mod, ty);

    switch (id) {
      case BUILTIN_STATIC_ASSERT:
        return;
      case BUILTIN_TRAP:
        enc.jmpLabel(this.trapLbl);
        return;
      case BUILTIN_IO_BARRIER:
        enc.mfence();
        return;
      case BUILTIN_THREAD_YIELD:
        enc.pause();
        return;
      case BUILTIN_THREAD_ID: {
        if (hasDst) {
          if (!this.usesThreads) {
            enc.xorRR32(X64_R10, X64_R10);
          } else {
            // Lookup gettid() in __ms_threads[0..MAX_THREADS-1].osTid; return 1-based slot or 0 for main.
            enc.movRI32(X64_RAX, SYS_GETTID);
            enc.syscall();
            enc.movRR32(X64_RCX, X64_RAX); // current OS tid
            enc.leaRipSym(X64_RSI, this.symThreadTbl, 0 as i64);
            enc.xorRR32(X64_R10, X64_R10); // i = 0
            let loopLbl = enc.newLabel();
            let foundLbl = enc.newLabel();
            let missLbl = enc.newLabel();
            enc.bindLabel(loopLbl);
            enc.cmpRI32(X64_R10, MAX_THREADS);
            enc.jccLabel(X64_CC_GE, missLbl);
            enc.movRM32(X64_RDX, X64_RSI, 8); // active
            enc.testRR32(X64_RDX, X64_RDX);
            let nextLbl = enc.newLabel();
            enc.jccLabel(X64_CC_E, nextLbl);
            enc.movRM32(X64_RDX, X64_RSI, 0); // osTid
            enc.cmpRR32(X64_RDX, X64_RCX);
            enc.jccLabel(X64_CC_E, foundLbl);
            enc.bindLabel(nextLbl);
            enc.addRI64(X64_RSI, THREAD_SLOT_SIZE);
            enc.addRI32(X64_R10, 1);
            enc.jmpLabel(loopLbl);
            enc.bindLabel(foundLbl);
            enc.addRI32(X64_R10, 1);
            let endLbl = enc.newLabel();
            enc.jmpLabel(endLbl);
            enc.bindLabel(missLbl);
            enc.xorRR32(X64_R10, X64_R10);
            enc.bindLabel(endLbl);
          }
          this.storeGprVal(ra, dst, X64_R10);
        }
        return;
      }
      case BUILTIN_THREAD_SPAWN: {
        // threadSpawn(fnIdx, stackHint, arg) -> 1-based slot handle (> 0) or -1 on error
        // Resolve fnTable[fnIdx]
        if (ac >= 1) this.loadGprVal(ra, fn.argPool[ast], X64_R10);
        else enc.xorRR32(X64_R10, X64_R10);
        if (ac >= 3) this.loadGprVal(ra, fn.argPool[ast + 2], X64_R11);
        else enc.xorRR32(X64_R11, X64_R11);
        let failLbl = enc.newLabel();
        let doneLbl = enc.newLabel();
        enc.cmpRI32(X64_R10, this.fnTableLen);
        enc.jccLabel(X64_CC_AE, failLbl);
        enc.leaRipSym(X64_RSI, this.symFnTable, 0 as i64);
        enc.movRR32(X64_R10, X64_R10);
        enc.movRM64SIB(X64_R10, X64_RSI, X64_R10, 3, 0);
        enc.testRR64(X64_R10, X64_R10);
        enc.jccLabel(X64_CC_E, failLbl);
        // Save fnPtr & arg on stack
        enc.pushR(X64_R10); // [rsp+8] = fnPtr
        enc.pushR(X64_R11); // [rsp+0] = arg
        // Claim a free slot in __ms_threads using LOCK CMPXCHG on active (0 -> 1)
        enc.leaRipSym(X64_RSI, this.symThreadTbl, 0 as i64);
        enc.xorRR32(X64_RCX, X64_RCX); // slotIdx = 0
        let claimLoop = enc.newLabel();
        let claimedLbl = enc.newLabel();
        let noSlotLbl = enc.newLabel();
        enc.bindLabel(claimLoop);
        enc.cmpRI32(X64_RCX, MAX_THREADS);
        enc.jccLabel(X64_CC_GE, noSlotLbl);
        enc.xorRR32(X64_RAX, X64_RAX);
        enc.movRI32(X64_RDX, 1);
        enc.movRI32(X64_R8, 8); // offset of `active`
        enc.lockCmpxchgMR32(X64_RSI, X64_R8, X64_RDX);
        enc.jccLabel(X64_CC_E, claimedLbl);
        enc.addRI64(X64_RSI, THREAD_SLOT_SIZE);
        enc.addRI32(X64_RCX, 1);
        enc.jmpLabel(claimLoop);

        enc.bindLabel(noSlotLbl);
        enc.addRI64(X64_RSP, 16);
        enc.jmpLabel(failLbl);

        enc.bindLabel(claimedLbl);
        // Save slotIdx & slotPtr
        enc.pushR(X64_RCX); // [rsp+8] = slotIdx
        enc.pushR(X64_RSI); // [rsp+0] = slotPtr
        // mmap(0, THREAD_STACK_SIZE, PROT_RW, MAP_PRIV_ANON_NORESERVE, -1, 0)
        enc.movRI32(X64_RAX, SYS_MMAP);
        enc.xorRR32(X64_RDI, X64_RDI);
        enc.movRI64(X64_RSI, THREAD_STACK_SIZE);
        enc.movRI32(X64_RDX, PROT_RW);
        enc.movRI32(X64_R10, MAP_PRIV_ANON_NORESERVE);
        enc.movRI64(X64_R8, -1 as i64);
        enc.xorRR32(X64_R9, X64_R9);
        enc.syscall();
        enc.cmpRI64(X64_RAX, -4096);
        let mmapOk = enc.newLabel();
        enc.jccLabel(X64_CC_BE, mmapOk);
        // Roll back slot.active = 0
        enc.popR(X64_RSI);
        enc.popR(X64_RCX);
        enc.addRI64(X64_RSP, 16);
        enc.xorRR32(X64_RDX, X64_RDX);
        enc.movMR32(X64_RSI, 8, X64_RDX);
        enc.jmpLabel(failLbl);

        enc.bindLabel(mmapOk);
        enc.popR(X64_R9);  // slotPtr
        enc.popR(X64_RCX); // slotIdx
        enc.popR(X64_R8);  // arg
        enc.popR(X64_R11); // fnPtr
        // Save stackBase in slot+16, init osTid=0, joinFutex=1, and allocate per-thread shadow stack
        enc.movMR64(X64_R9, 16, X64_RAX);
        enc.xorRR32(X64_RDX, X64_RDX);
        enc.movMR32(X64_R9, 0, X64_RDX);
        enc.movRI32(X64_RDX, 1);
        enc.movMR32(X64_R9, 4, X64_RDX);
        enc.pushR(X64_RAX);
        enc.leaRipSym(X64_RDI, this.symBump, 0 as i64);
        enc.xorRR32(X64_RSI, X64_RSI);
        enc.movRI32(X64_RDX, DEFAULT_STACK_SPAN);
        enc.lockXaddMR32(X64_RDI, X64_RSI, X64_RDX);
        enc.movMR32(X64_R9, 24, X64_RDX);
        enc.addRI32(X64_RDX, DEFAULT_STACK_SPAN);
        enc.movMR32(X64_R9, 28, X64_RDX);
        enc.popR(X64_RAX);
        // Prepare child stack top: [fnPtr, arg]
        enc.movRI64(X64_RDX, THREAD_STACK_SIZE - (16 as i64));
        enc.leaRMSIB(X64_RSI, X64_RAX, X64_RDX, 0, 0);
        enc.movMR64(X64_RSI, 0, X64_R11);
        enc.movMR64(X64_RSI, 8, X64_R8);
        // Save slotIdx across clone syscall (preserve in RBP-temp!)
        enc.movMR32(X64_RBP, -ra.parCopyTmpOff, X64_RCX);
        enc.movMR64(X64_RBP, -(ra.parCopyTmpOff - 8), X64_R9);
        // clone(CLONE_THREAD_FLAGS, child_stack=RSI, parent_tid=&slot.osTid, child_tid=&slot.joinFutex, tls=0)
        enc.movRI32(X64_RDI, CLONE_THREAD_FLAGS);
        enc.leaRM(X64_RDX, X64_R9, 0);  // &slot.osTid
        enc.leaRM(X64_R10, X64_R9, 4);  // &slot.joinFutex
        enc.xorRR32(X64_R8, X64_R8);    // tls = 0
        enc.movRI32(X64_RAX, SYS_CLONE);
        enc.syscall();
        enc.testRR64(X64_RAX, X64_RAX);
        enc.jccLabel(X64_CC_E, this.threadEntryLbl); // child jumps to entry stub
        enc.jccLabel(X64_CC_S, failLbl);             // parent error (note: rare)
        // Parent success: return slotIdx + 1
        enc.movRM32(X64_RAX, X64_RBP, -ra.parCopyTmpOff);
        enc.addRI32(X64_RAX, 1);
        enc.jmpLabel(doneLbl);
        enc.bindLabel(failLbl);
        enc.movRI32(X64_RAX, -1);
        enc.bindLabel(doneLbl);
        if (hasDst) this.storeGprVal(ra, dst, X64_RAX);
        return;
      }
      case BUILTIN_THREAD_JOIN: {
        // threadJoin(handle) -> 0 on first join, -1 if invalid or already joined
        let failLbl = enc.newLabel();
        let doneLbl = enc.newLabel();
        if (ac < 1) {
          if (hasDst) { enc.movRI32(X64_RAX, -1); this.storeGprVal(ra, dst, X64_RAX); }
          return;
        }
        this.loadGprVal(ra, fn.argPool[ast], X64_RCX);
        enc.subRI32(X64_RCX, 1);
        enc.cmpRI32(X64_RCX, MAX_THREADS);
        enc.jccLabel(X64_CC_AE, failLbl);
        enc.leaRipSym(X64_RSI, this.symThreadTbl, 0 as i64);
        enc.imulRRI32(X64_RCX, X64_RCX, THREAD_SLOT_SIZE);
        enc.addRR64(X64_RSI, X64_RCX);
        // Atomically transition active 1 -> 2 (only one joiner wins)
        enc.movRI32(X64_RAX, 1);
        enc.movRI32(X64_RDX, 2);
        enc.movRI32(X64_R8, 8);
        enc.lockCmpxchgMR32(X64_RSI, X64_R8, X64_RDX);
        enc.jccLabel(X64_CC_NE, failLbl);
        // Save slotPtr in parCopyTmpOff
        enc.movMR64(X64_RBP, -ra.parCopyTmpOff, X64_RSI);
        // Wait until slot.joinFutex == 0
        let waitLoop = enc.newLabel();
        let joinedLbl = enc.newLabel();
        enc.bindLabel(waitLoop);
        enc.movRM64(X64_RDI, X64_RBP, -ra.parCopyTmpOff);
        enc.movRM32(X64_RDX, X64_RDI, 4); // val = slot.joinFutex
        enc.testRR32(X64_RDX, X64_RDX);
        enc.jccLabel(X64_CC_E, joinedLbl);
        enc.addRI64(X64_RDI, 4);          // &slot.joinFutex
        enc.movRI32(X64_RSI, FUTEX_WAIT);
        enc.xorRR32(X64_R10, X64_R10);    // timeout = NULL
        enc.xorRR32(X64_R8, X64_R8);
        enc.xorRR32(X64_R9, X64_R9);
        enc.movRI32(X64_RAX, SYS_FUTEX);
        enc.syscall();
        enc.jmpLabel(waitLoop);
        enc.bindLabel(joinedLbl);
        enc.movRM64(X64_RSI, X64_RBP, -ra.parCopyTmpOff);
        // Unmap thread stack
        enc.movRM64(X64_RDI, X64_RSI, 16);
        enc.testRR64(X64_RDI, X64_RDI);
        let skipUnmap = enc.newLabel();
        enc.jccLabel(X64_CC_E, skipUnmap);
        enc.movRI64(X64_RSI, THREAD_STACK_SIZE);
        enc.movRI32(X64_RAX, SYS_MUNMAP);
        enc.syscall();
        enc.bindLabel(skipUnmap);
        // Reset slot state (active=0, osTid=0, stackBase=0)
        enc.movRM64(X64_RSI, X64_RBP, -ra.parCopyTmpOff);
        enc.xorRR32(X64_RAX, X64_RAX);
        enc.movMR32(X64_RSI, 0, X64_RAX);
        enc.movMR64(X64_RSI, 16, X64_RAX);
        enc.mfence();
        enc.movMR32(X64_RSI, 8, X64_RAX);
        enc.jmpLabel(doneLbl);
        enc.bindLabel(failLbl);
        enc.movRI32(X64_RAX, -1);
        enc.bindLabel(doneLbl);
        if (hasDst) this.storeGprVal(ra, dst, X64_RAX);
        return;
      }
      case BUILTIN_ATOMIC_WAIT:
      case BUILTIN_ATOMIC_WAIT64: {
        // Real Linux futex wait: 0=ok/woken, 1=not-equal (-EAGAIN), 2=timed-out (-ETIMEDOUT)
        let is64W = id == BUILTIN_ATOMIC_WAIT64;
        if (ac < 2) {
          if (hasDst) { enc.movRI32(X64_RAX, 1); this.storeGprVal(ra, dst, X64_RAX); }
          return;
        }
        this.loadGprVal(ra, fn.argPool[ast], X64_RDI);
        this.zextPtrReg(X64_RDI);
        enc.addRR64(X64_RDI, X64_R15);
        this.loadGprVal(ra, fn.argPool[ast + 1], X64_RDX);
        if (is64W) {
          let neLbl = enc.newLabel();
          let eqLbl = enc.newLabel();
          enc.movRM64(X64_RAX, X64_RDI, 0);
          enc.cmpRR64(X64_RAX, X64_RDX);
          enc.jccLabel(X64_CC_E, eqLbl);
          enc.bindLabel(neLbl);
          enc.movRI32(X64_RAX, 1);
          let earlyDone = enc.newLabel();
          enc.jmpLabel(earlyDone);
          enc.bindLabel(eqLbl);
          let hasTimeout = false;
          let infLbl = enc.newLabel();
          let doFutex = enc.newLabel();
          if (ac >= 3) {
            hasTimeout = true;
            this.loadGprVal(ra, fn.argPool[ast + 2], X64_RAX);
            enc.testRR64(X64_RAX, X64_RAX);
            enc.jccLabel(X64_CC_S, infLbl);
            enc.pushR(X64_RDX);
            enc.movRI64(X64_RCX, 1000000000 as i64);
            enc.xorRR32(X64_RDX, X64_RDX);
            enc.divR64(X64_RCX);
            enc.movMR64(X64_RBP, -ra.parCopyTmpOff, X64_RAX);
            enc.movMR64(X64_RBP, -(ra.parCopyTmpOff - 8), X64_RDX);
            enc.popR(X64_RDX);
            enc.leaRM(X64_R10, X64_RBP, -ra.parCopyTmpOff);
            enc.jmpLabel(doFutex);
          }
          enc.bindLabel(infLbl);
          enc.xorRR32(X64_R10, X64_R10);
          enc.bindLabel(doFutex);
          if (!hasTimeout) enc.nop();
          enc.movRI32(X64_RSI, FUTEX_WAIT);
          enc.xorRR32(X64_R8, X64_R8);
          enc.xorRR32(X64_R9, X64_R9);
          enc.movRI32(X64_RAX, SYS_FUTEX);
          enc.syscall();
          let retNe64 = enc.newLabel();
          let retTo64 = enc.newLabel();
          enc.cmpRI64(X64_RAX, -11);
          enc.jccLabel(X64_CC_E, retNe64);
          enc.cmpRI64(X64_RAX, -110);
          enc.jccLabel(X64_CC_E, retTo64);
          enc.xorRR32(X64_RAX, X64_RAX);
          enc.jmpLabel(earlyDone);
          enc.bindLabel(retNe64);
          enc.movRI32(X64_RAX, 1);
          enc.jmpLabel(earlyDone);
          enc.bindLabel(retTo64);
          enc.movRI32(X64_RAX, 2);
          enc.bindLabel(earlyDone);
          if (hasDst) this.storeGprVal(ra, dst, X64_RAX);
          return;
        }
        let hasTimeout = false;
        let infLbl = enc.newLabel();
        let doFutex = enc.newLabel();
        if (ac >= 3) {
          hasTimeout = true;
          this.loadGprVal(ra, fn.argPool[ast + 2], X64_RAX);
          enc.testRR64(X64_RAX, X64_RAX);
          enc.jccLabel(X64_CC_S, infLbl);
          // Convert timeout ns -> struct timespec { sec, nsec } in parCopyTmpOff
          enc.pushR(X64_RDX);
          enc.movRI64(X64_RCX, 1000000000 as i64);
          enc.xorRR32(X64_RDX, X64_RDX);
          enc.divR64(X64_RCX);
          enc.movMR64(X64_RBP, -ra.parCopyTmpOff, X64_RAX);
          enc.movMR64(X64_RBP, -(ra.parCopyTmpOff - 8), X64_RDX);
          enc.popR(X64_RDX);
          enc.leaRM(X64_R10, X64_RBP, -ra.parCopyTmpOff);
          enc.jmpLabel(doFutex);
        }
        enc.bindLabel(infLbl);
        enc.xorRR32(X64_R10, X64_R10);
        enc.bindLabel(doFutex);
        if (!hasTimeout) enc.nop();
        enc.movRI32(X64_RSI, FUTEX_WAIT);
        enc.xorRR32(X64_R8, X64_R8);
        enc.xorRR32(X64_R9, X64_R9);
        enc.movRI32(X64_RAX, SYS_FUTEX);
        enc.syscall();
        let retOk = enc.newLabel();
        let retNe = enc.newLabel();
        let retTo = enc.newLabel();
        let retDone = enc.newLabel();
        enc.cmpRI64(X64_RAX, -11); // -EAGAIN
        enc.jccLabel(X64_CC_E, retNe);
        enc.cmpRI64(X64_RAX, -110); // -ETIMEDOUT
        enc.jccLabel(X64_CC_E, retTo);
        enc.bindLabel(retOk);
        enc.xorRR32(X64_RAX, X64_RAX);
        enc.jmpLabel(retDone);
        enc.bindLabel(retNe);
        enc.movRI32(X64_RAX, 1);
        enc.jmpLabel(retDone);
        enc.bindLabel(retTo);
        enc.movRI32(X64_RAX, 2);
        enc.bindLabel(retDone);
        if (hasDst) this.storeGprVal(ra, dst, X64_RAX);
        return;
      }
      case BUILTIN_ATOMIC_NOTIFY: {
        if (ac < 2) {
          if (hasDst) { enc.xorRR32(X64_RAX, X64_RAX); this.storeGprVal(ra, dst, X64_RAX); }
          return;
        }
        this.loadGprVal(ra, fn.argPool[ast], X64_RDI);
        this.zextPtrReg(X64_RDI);
        enc.addRR64(X64_RDI, X64_R15);
        this.loadGprVal(ra, fn.argPool[ast + 1], X64_RDX);
        enc.movRI32(X64_RSI, FUTEX_WAKE);
        enc.xorRR32(X64_R10, X64_R10);
        enc.xorRR32(X64_R8, X64_R8);
        enc.xorRR32(X64_R9, X64_R9);
        enc.movRI32(X64_RAX, SYS_FUTEX);
        enc.syscall();
        let okLbl = enc.newLabel();
        enc.testRR64(X64_RAX, X64_RAX);
        enc.jccLabel(X64_CC_GE, okLbl);
        enc.xorRR32(X64_RAX, X64_RAX);
        enc.bindLabel(okLbl);
        if (hasDst) this.storeGprVal(ra, dst, X64_RAX);
        return;
      }
      case BUILTIN_MIR_SP_SAVE: {
        if (hasDst) {
          this.emitLoadSp(X64_R10);
          this.storeGprVal(ra, dst, X64_R10);
        }
        return;
      }
      case BUILTIN_MIR_SP_RESTORE: {
        if (ac >= 1) {
          this.loadGprVal(ra, fn.argPool[ast], X64_R10);
          this.emitStoreSp(X64_R10);
        }
        return;
      }
      case BUILTIN_STACK_ALLOC: {
        if (ac >= 1) this.loadGprVal(ra, fn.argPool[ast], X64_RAX);
        else enc.movRI32(X64_RAX, 16);
        // Align up to 16 bytes (matches System V AMD64 x86_64-linux stack alignment contract)
        enc.addRI32(X64_RAX, 15);
        enc.andRI32(X64_RAX, -16);
        this.emitLoadSp(X64_R10);
        enc.movRR32(X64_R11, X64_R10);
        enc.addRR32(X64_R11, X64_RAX);
        let okLbl = enc.newLabel();
        this.emitLoadSpLimit(X64_RCX);
        enc.cmpRR32(X64_R11, X64_RCX);
        enc.jccLabel(X64_CC_BE, okLbl);
        enc.jmpLabel(this.trapLbl);
        enc.bindLabel(okLbl);
        this.emitStoreSp(X64_R11);
        // Zero allocated region
        enc.movRR32(X64_RCX, X64_RAX);
        enc.leaRMSIB(X64_RDI, X64_R15, X64_R10, 0, 0);
        enc.xorRR32(X64_RAX, X64_RAX);
        enc.cld();
        enc.repStosb();
        if (hasDst) this.storeGprVal(ra, dst, X64_R10);
        return;
      }
      case BUILTIN_CT_DECLASSIFY_I32: {
        if (hasDst && ac >= 1) {
          this.loadGprVal(ra, fn.argPool[ast], X64_R10);
          this.storeGprVal(ra, dst, X64_R10);
        }
        return;
      }
      case BUILTIN_TARGET_MODE: {
        if (hasDst) {
          enc.movRI32(X64_R10, 1);
          this.storeGprVal(ra, dst, X64_R10);
        }
        return;
      }
      case BUILTIN_CALL_INDIRECT1: {
        this.pc.reset();
        if (ac >= 1) this.pc.add(LOC_GPR, X64_RDI, ra.valLocKind[fn.argPool[ast]], ra.valLocIdx[fn.argPool[ast]], false);
        if (ac >= 2) this.pc.add(LOC_GPR, X64_RSI, ra.valLocKind[fn.argPool[ast + 1]], ra.valLocIdx[fn.argPool[ast + 1]], false);
        this.pc.emit(enc, ra.parCopyTmpOff);
        if (ac < 1) enc.xorRR32(X64_RDI, X64_RDI);
        if (ac < 2) enc.xorRR32(X64_RSI, X64_RSI);
        enc.callLabel(this.callInd1Lbl);
        if (hasDst) this.storeGprVal(ra, dst, X64_RAX);
        return;
      }
      case BUILTIN_CALL_INDIRECT_RANGE: {
        this.pc.reset();
        if (ac >= 1) this.pc.add(LOC_GPR, X64_RDI, ra.valLocKind[fn.argPool[ast]], ra.valLocIdx[fn.argPool[ast]], false);
        if (ac >= 2) this.pc.add(LOC_GPR, X64_RSI, ra.valLocKind[fn.argPool[ast + 1]], ra.valLocIdx[fn.argPool[ast + 1]], false);
        if (ac >= 3) this.pc.add(LOC_GPR, X64_RDX, ra.valLocKind[fn.argPool[ast + 2]], ra.valLocIdx[fn.argPool[ast + 2]], false);
        if (ac >= 4) this.pc.add(LOC_GPR, X64_RCX, ra.valLocKind[fn.argPool[ast + 3]], ra.valLocIdx[fn.argPool[ast + 3]], false);
        this.pc.emit(enc, ra.parCopyTmpOff);
        if (ac < 1) enc.xorRR32(X64_RDI, X64_RDI);
        if (ac < 2) enc.xorRR32(X64_RSI, X64_RSI);
        if (ac < 3) enc.xorRR32(X64_RDX, X64_RDX);
        if (ac < 4) enc.xorRR32(X64_RCX, X64_RCX);
        enc.callLabel(this.callIndRangeLbl);
        if (hasDst) this.storeGprVal(ra, dst, X64_RAX);
        return;
      }
      case BUILTIN_SYSCALL: {
        if (!this.isExe || ac < 1) {
          if (hasDst) { enc.movRI64(X64_R10, -1 as i64); this.storeGprVal(ra, dst, X64_R10); }
          return;
        }
        // Linux x86-64 syscall ABI: rax=nr, rdi, rsi, rdx, r10, r8, r9 (parallel-copy avoids aliasing)
        this.pc.reset();
        this.pc.add(LOC_GPR, X64_RAX, ra.valLocKind[fn.argPool[ast]], ra.valLocIdx[fn.argPool[ast]], false);
        if (ac >= 2) this.pc.add(LOC_GPR, X64_RDI, ra.valLocKind[fn.argPool[ast + 1]], ra.valLocIdx[fn.argPool[ast + 1]], false);
        if (ac >= 3) this.pc.add(LOC_GPR, X64_RSI, ra.valLocKind[fn.argPool[ast + 2]], ra.valLocIdx[fn.argPool[ast + 2]], false);
        if (ac >= 4) this.pc.add(LOC_GPR, X64_RDX, ra.valLocKind[fn.argPool[ast + 3]], ra.valLocIdx[fn.argPool[ast + 3]], false);
        if (ac >= 5) this.pc.add(LOC_GPR, X64_R10, ra.valLocKind[fn.argPool[ast + 4]], ra.valLocIdx[fn.argPool[ast + 4]], false);
        if (ac >= 6) this.pc.add(LOC_GPR, X64_R8, ra.valLocKind[fn.argPool[ast + 5]], ra.valLocIdx[fn.argPool[ast + 5]], false);
        if (ac >= 7) this.pc.add(LOC_GPR, X64_R9, ra.valLocKind[fn.argPool[ast + 6]], ra.valLocIdx[fn.argPool[ast + 6]], false);
        this.pc.emit(enc, ra.parCopyTmpOff);
        enc.syscall();
        if (hasDst) this.storeGprVal(ra, dst, X64_RAX);
        return;
      }
      // Scalar F64 math builtins
      case BUILTIN_F64_SQRT: {
        this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        enc.sqrtsdXX(X64_XMM14, X64_XMM14);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64_ABS: {
        this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        enc.movqRX(X64_R10, X64_XMM14);
        enc.movRI64(X64_R11, 0x7fffffffffffffff as i64);
        enc.andRR64(X64_R10, X64_R11);
        enc.movqXR(X64_XMM14, X64_R10);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64_COPYSIGN: {
        this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        this.loadXmmVal(ra, fn, fn.argPool[ast + 1], X64_XMM15);
        enc.movqRX(X64_R10, X64_XMM14);
        enc.movqRX(X64_R11, X64_XMM15);
        enc.movRI64(X64_RAX, 0x7fffffffffffffff as i64);
        enc.andRR64(X64_R10, X64_RAX);
        enc.notR64(X64_RAX);
        enc.andRR64(X64_R11, X64_RAX);
        enc.orRR64(X64_R10, X64_R11);
        enc.movqXR(X64_XMM14, X64_R10);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64_MIN: {
        this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        this.loadXmmVal(ra, fn, fn.argPool[ast + 1], X64_XMM15);
        this.emitVecFloatMinMax(ra, true, false);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64_MAX: {
        this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        this.loadXmmVal(ra, fn, fn.argPool[ast + 1], X64_XMM15);
        this.emitVecFloatMinMax(ra, true, true);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64_FLOOR: {
        this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        enc.roundsdXXI(X64_XMM14, X64_XMM14, 1);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64_CEIL: {
        this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        enc.roundsdXXI(X64_XMM14, X64_XMM14, 2);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64_TRUNC: {
        this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        enc.roundsdXXI(X64_XMM14, X64_XMM14, 3);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64_NEAREST: {
        this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        enc.roundsdXXI(X64_XMM14, X64_XMM14, 0);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      // Scalar F32 math builtins
      case BUILTIN_F32_SQRT: {
        this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        enc.sqrtssXX(X64_XMM14, X64_XMM14);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F32_ABS: {
        this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        enc.movdRX(X64_R10, X64_XMM14);
        enc.andRI32(X64_R10, 0x7fffffff);
        enc.movdXR(X64_XMM14, X64_R10);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F32_COPYSIGN: {
        this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        this.loadXmmVal(ra, fn, fn.argPool[ast + 1], X64_XMM15);
        enc.movdRX(X64_R10, X64_XMM14);
        enc.movdRX(X64_R11, X64_XMM15);
        enc.andRI32(X64_R10, 0x7fffffff);
        enc.andRI32(X64_R11, -2147483648);
        enc.orRR32(X64_R10, X64_R11);
        enc.movdXR(X64_XMM14, X64_R10);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F32_MIN: {
        this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        this.loadXmmVal(ra, fn, fn.argPool[ast + 1], X64_XMM15);
        this.emitVecFloatMinMax(ra, false, false);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F32_MAX: {
        this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        this.loadXmmVal(ra, fn, fn.argPool[ast + 1], X64_XMM15);
        this.emitVecFloatMinMax(ra, false, true);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F32_FLOOR: {
        this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        enc.roundssXXI(X64_XMM14, X64_XMM14, 1);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F32_CEIL: {
        this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        enc.roundssXXI(X64_XMM14, X64_XMM14, 2);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F32_TRUNC: {
        this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        enc.roundssXXI(X64_XMM14, X64_XMM14, 3);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F32_NEAREST: {
        this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        enc.roundssXXI(X64_XMM14, X64_XMM14, 0);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      // ─── 128-bit SIMD Builtins (SSE2 / SSE3 / SSSE3 / SSE4.1) ──────────────
      case BUILTIN_SIMD_LOAD128: {
        this.loadGprVal(ra, fn.argPool[ast], X64_R10);
        this.zextPtrReg(X64_R10);
        enc.movdquXMSIB(X64_XMM14, X64_R15, X64_R10, 0, 0);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_SIMD_STORE128: {
        this.loadGprVal(ra, fn.argPool[ast], X64_R10);
        this.zextPtrReg(X64_R10);
        this.loadVecVal(ra, fn.argPool[ast + 1], X64_XMM14);
        enc.movdquMXSIB(X64_R15, X64_R10, 0, 0, X64_XMM14);
        return;
      }
      case BUILTIN_F32X4_SPLAT: {
        this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        enc.shufpsXXI(X64_XMM14, X64_XMM14, 0);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64X2_SPLAT: {
        this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        enc.movlhpsXX(X64_XMM14, X64_XMM14);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_I32X4_SPLAT: {
        this.loadGprVal(ra, fn.argPool[ast], X64_R10);
        enc.movdXR(X64_XMM14, X64_R10);
        enc.pshufdXXI(X64_XMM14, X64_XMM14, 0);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F32X4_EXTRACT:
      case BUILTIN_F64X2_EXTRACT:
      case BUILTIN_I32X4_EXTRACT: {
        this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);
        let lane = 0;
        if (ac >= 2) {
          let lv = fn.argPool[ast + 1];
          let di = fn.valDefInst[lv];
          if (di >= 0 && (fn.instOp[di] as i32) == MIR_OP_CONST_INT) lane = fn.instImm64[di] as i32;
        }
        if (id == BUILTIN_F64X2_EXTRACT) {
          if ((lane & 1) != 0) enc.shufpdXXI(X64_XMM14, X64_XMM14, 1);
          this.storeXmmVal(ra, fn, dst, X64_XMM14);
        } else if (id == BUILTIN_F32X4_EXTRACT) {
          let l = lane & 3;
          if (l != 0) enc.pshufdXXI(X64_XMM14, X64_XMM14, l);
          this.storeXmmVal(ra, fn, dst, X64_XMM14);
        } else {
          enc.pextrdRXI(X64_R10, X64_XMM14, lane & 3);
          this.storeGprVal(ra, dst, X64_R10);
        }
        return;
      }
      case BUILTIN_F32X4_ADD:
      case BUILTIN_F32X4_SUB:
      case BUILTIN_F32X4_MUL:
      case BUILTIN_F32X4_DIV: {
        this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);
        this.loadVecVal(ra, fn.argPool[ast + 1], X64_XMM15);
        if (id == BUILTIN_F32X4_ADD) enc.addpsXX(X64_XMM14, X64_XMM15);
        else if (id == BUILTIN_F32X4_SUB) enc.subpsXX(X64_XMM14, X64_XMM15);
        else if (id == BUILTIN_F32X4_MUL) enc.mulpsXX(X64_XMM14, X64_XMM15);
        else enc.divpsXX(X64_XMM14, X64_XMM15);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F32X4_MIN:
      case BUILTIN_F32X4_MAX: {
        this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);
        this.loadVecVal(ra, fn.argPool[ast + 1], X64_XMM15);
        this.emitVecFloatMinMax(ra, false, id == BUILTIN_F32X4_MAX);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F32X4_SQRT: {
        this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);
        enc.sqrtpsXX(X64_XMM14, X64_XMM14);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F32X4_ABS: {
        this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);
        enc.movRI32(X64_R10, 0x7fffffff);
        enc.movdXR(X64_XMM15, X64_R10);
        enc.pshufdXXI(X64_XMM15, X64_XMM15, 0);
        enc.andpsXX(X64_XMM14, X64_XMM15);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F32X4_NEG: {
        this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);
        enc.movRI32(X64_R10, -2147483648);
        enc.movdXR(X64_XMM15, X64_R10);
        enc.pshufdXXI(X64_XMM15, X64_XMM15, 0);
        enc.xorpsXX(X64_XMM14, X64_XMM15);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F32X4_NEAREST:
      case BUILTIN_F32X4_FLOOR:
      case BUILTIN_F32X4_CEIL:
      case BUILTIN_F32X4_TRUNC: {
        let mode = 0;
        if (id == BUILTIN_F32X4_FLOOR) mode = 1;
        else if (id == BUILTIN_F32X4_CEIL) mode = 2;
        else if (id == BUILTIN_F32X4_TRUNC) mode = 3;
        this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);
        enc.roundpsXXI(X64_XMM14, X64_XMM14, mode);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64X2_ADD:
      case BUILTIN_F64X2_SUB:
      case BUILTIN_F64X2_MUL:
      case BUILTIN_F64X2_DIV: {
        this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);
        this.loadVecVal(ra, fn.argPool[ast + 1], X64_XMM15);
        if (id == BUILTIN_F64X2_ADD) enc.addpdXX(X64_XMM14, X64_XMM15);
        else if (id == BUILTIN_F64X2_SUB) enc.subpdXX(X64_XMM14, X64_XMM15);
        else if (id == BUILTIN_F64X2_MUL) enc.mulpdXX(X64_XMM14, X64_XMM15);
        else enc.divpdXX(X64_XMM14, X64_XMM15);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64X2_MIN:
      case BUILTIN_F64X2_MAX: {
        this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);
        this.loadVecVal(ra, fn.argPool[ast + 1], X64_XMM15);
        this.emitVecFloatMinMax(ra, true, id == BUILTIN_F64X2_MAX);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64X2_SQRT: {
        this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);
        enc.sqrtpdXX(X64_XMM14, X64_XMM14);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64X2_ABS: {
        this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);
        enc.movRI64(X64_R10, 0x7fffffffffffffff as i64);
        enc.movqXR(X64_XMM15, X64_R10);
        enc.movlhpsXX(X64_XMM15, X64_XMM15);
        enc.andpdXX(X64_XMM14, X64_XMM15);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64X2_NEG: {
        this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);
        enc.movRI64(X64_R10, (-9223372036854775807 as i64) - (1 as i64));
        enc.movqXR(X64_XMM15, X64_R10);
        enc.movlhpsXX(X64_XMM15, X64_XMM15);
        enc.xorpdXX(X64_XMM14, X64_XMM15);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64X2_NEAREST:
      case BUILTIN_F64X2_FLOOR:
      case BUILTIN_F64X2_CEIL:
      case BUILTIN_F64X2_TRUNC: {
        let mode = 0;
        if (id == BUILTIN_F64X2_FLOOR) mode = 1;
        else if (id == BUILTIN_F64X2_CEIL) mode = 2;
        else if (id == BUILTIN_F64X2_TRUNC) mode = 3;
        this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);
        enc.roundpdXXI(X64_XMM14, X64_XMM14, mode);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_I32X4_ADD:
      case BUILTIN_I32X4_SUB:
      case BUILTIN_I32X4_MUL:
      case BUILTIN_I32X4_MIN_S:
      case BUILTIN_I32X4_MAX_S:
      case BUILTIN_I32X4_AND:
      case BUILTIN_V128_AND:
      case BUILTIN_I32X4_OR:
      case BUILTIN_V128_OR:
      case BUILTIN_I32X4_XOR:
      case BUILTIN_V128_XOR: {
        this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);
        this.loadVecVal(ra, fn.argPool[ast + 1], X64_XMM15);
        if (id == BUILTIN_I32X4_ADD) enc.padddXX(X64_XMM14, X64_XMM15);
        else if (id == BUILTIN_I32X4_SUB) enc.psubdXX(X64_XMM14, X64_XMM15);
        else if (id == BUILTIN_I32X4_MUL) enc.pmulldXX(X64_XMM14, X64_XMM15);
        else if (id == BUILTIN_I32X4_MIN_S) enc.pminsdXX(X64_XMM14, X64_XMM15);
        else if (id == BUILTIN_I32X4_MAX_S) enc.pmaxsdXX(X64_XMM14, X64_XMM15);
        else if (id == BUILTIN_I32X4_AND || id == BUILTIN_V128_AND) enc.pandXX(X64_XMM14, X64_XMM15);
        else if (id == BUILTIN_I32X4_OR || id == BUILTIN_V128_OR) enc.porXX(X64_XMM14, X64_XMM15);
        else enc.pxorXX(X64_XMM14, X64_XMM15);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_I32X4_ABS: {
        this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);
        enc.pabsdXX(X64_XMM14, X64_XMM14);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_I32X4_NEG: {
        this.loadVecVal(ra, fn.argPool[ast], X64_XMM15);
        enc.pxorXX(X64_XMM14, X64_XMM14);
        enc.psubdXX(X64_XMM14, X64_XMM15);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_V128_NOT: {
        this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);
        enc.pcmpeqdXX(X64_XMM15, X64_XMM15);
        enc.pxorXX(X64_XMM14, X64_XMM15);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      default: {
        this.failBuiltin(id);
        return;
      }
    }
  }

  // ─── Function Emission ─────────────────────────────────────────────────────
  private emitFunction(fnIdx: i32): void {
    let mod = this.mod;
    let enc = this.enc;
    let fn = mod.getFunc(fnIdx);

    enc.align(16, 0x90);
    let fnStart = enc.pos();
    enc.bindLabel(this.fnLbl[fnIdx]);
    this.fnTextOff[fnIdx] = fnStart;
    this.vsOff[this.symFunc[fnIdx]] = fnStart as i64;

    if (fn.linkage == LINK_IMPORT || fn.linkage == LINK_EXTERN_C) {
      if (this.isExe) {
        let sPtr = fn.impSymPtr if fn.impSymLen > 0 else fn.namePtr;
        let sLen = fn.impSymLen if fn.impSymLen > 0 else fn.nameLen;
        if (sLen == 9 && bytesSliceEqual(sPtr, 9, "proc_exit" as usize, 9)) {
          // proc_exit(edi=code) -> SYS_exit_group(code)
          enc.movRI32(X64_RAX, SYS_EXIT_GROUP);
          enc.syscall();
          enc.ud2();
        } else if (sLen == 8 && bytesSliceEqual(sPtr, 8, "fd_write" as usize, 8)) {
          // fd_write(edi=fd, esi=iovsOff, edx=iovsLen, ecx=nwrittenOff) -> eax=0
          // Each WASI iovec is { bufOff: u32, bufLen: u32 } in linear memory.
          enc.pushR(X64_RBX);
          enc.pushR(X64_R12);
          enc.pushR(X64_R13);
          enc.pushR(X64_R14);
          enc.pushR(X64_R15);
          enc.movLoadRipSym64(X64_R15, this.symMemBase, 0 as i64);
          enc.movRR32(X64_RBX, X64_RDI); // fd
          enc.movRR32(X64_R12, X64_RSI); // iovs offset
          enc.movRR32(X64_R13, X64_RDX); // iovs count
          enc.movRR32(X64_R14, X64_RCX); // nwritten offset
          enc.xorRR32(X64_R9, X64_R9);   // total bytes written
          let loopLbl = enc.newLabel();
          let doneLbl = enc.newLabel();
          enc.bindLabel(loopLbl);
          enc.testRR32(X64_R13, X64_R13);
          enc.jccLabel(X64_CC_E, doneLbl);
          enc.movRM32SIB(X64_RSI, X64_R15, X64_R12, 0, 0); // bufOff
          enc.movRM32SIB(X64_RDX, X64_R15, X64_R12, 0, 4); // bufLen
          enc.addRR64(X64_RSI, X64_R15);
          enc.movRR32(X64_RDI, X64_RBX);
          enc.pushR(X64_R9);
          enc.movRI32(X64_RAX, SYS_WRITE);
          enc.syscall();
          enc.popR(X64_R9);
          enc.testRR64(X64_RAX, X64_RAX);
          let skipAdd = enc.newLabel();
          enc.jccLabel(X64_CC_S, skipAdd);
          enc.addRR32(X64_R9, X64_RAX);
          enc.bindLabel(skipAdd);
          enc.addRI32(X64_R12, 8);
          enc.subRI32(X64_R13, 1);
          enc.jmpLabel(loopLbl);
          enc.bindLabel(doneLbl);
          enc.testRR32(X64_R14, X64_R14);
          let skipNw = enc.newLabel();
          enc.jccLabel(X64_CC_E, skipNw);
          enc.movMR32SIB(X64_R15, X64_R14, 0, 0, X64_R9);
          enc.bindLabel(skipNw);
          enc.xorRR32(X64_RAX, X64_RAX);
          enc.popR(X64_R15);
          enc.popR(X64_R14);
          enc.popR(X64_R13);
          enc.popR(X64_R12);
          enc.popR(X64_RBX);
          enc.ret();
        } else if (sLen == 8 && bytesSliceEqual(sPtr, 8, "fd_close" as usize, 8)) {
          // fd_close(edi=fd) -> SYS_close(fd), returns 0 on ok or 8 (EBADF) on error
          enc.movRI32(X64_RAX, 3); // SYS_close
          enc.syscall();
          let okLbl = enc.newLabel();
          enc.testRR64(X64_RAX, X64_RAX);
          enc.jccLabel(X64_CC_GE, okLbl);
          enc.movRI32(X64_RAX, 8);
          let doneClose = enc.newLabel();
          enc.jmpLabel(doneClose);
          enc.bindLabel(okLbl);
          enc.xorRR32(X64_RAX, X64_RAX);
          enc.bindLabel(doneClose);
          enc.ret();
        } else if (
          (sLen == 18 && bytesSliceEqual(sPtr, 18, "ms_net_tcp_connect" as usize, 18)) ||
          (sLen == 15 && bytesSliceEqual(sPtr, 15, "ms_net_tcp_bind" as usize, 15)) ||
          (sLen == 17 && bytesSliceEqual(sPtr, 17, "ms_net_local_port" as usize, 17)) ||
          (sLen == 15 && bytesSliceEqual(sPtr, 15, "ms_net_udp_bind" as usize, 15))
        ) {
          // Portable socket PAL stub matching run-wasm.mjs (-ENOSYS = -52)
          enc.movRI32(X64_RAX, -52);
          enc.ret();
        } else {
          // Other external imports cannot be resolved in standalone ET_EXEC; trap safely.
          enc.ud2();
        }
        this.fnTextEnd[fnIdx] = enc.pos();
        this.vsSize[this.symFunc[fnIdx]] = (enc.pos() - fnStart) as i64;
      }
      return;
    }

    // Interface vtable dispatcher synthesis (`*__vdisp_*`):
    // Matches c23-mir.ms:972 & wasm-mir.ms — dispatches `fnTable[tag]` forwarding remaining args.
    // Pure tail-call preserves return address, XMM0..XMM7 float/vec args, and RAX/XMM0 return value.
    if (fn.paramCount >= 1 && x64BytesContains(fn.namePtr, fn.nameLen, "__vdisp_" as usize, 8)) {
      enc.cmpRI32(X64_RDI, this.fnTableLen);
      enc.jccLabel(X64_CC_AE, this.trapLbl);
      enc.leaRipSym(X64_R10, this.symFnTable, 0 as i64);
      enc.movRR32(X64_RAX, X64_RDI);
      enc.movRM64SIB(X64_R11, X64_R10, X64_RAX, 3, 0);
      enc.testRR64(X64_R11, X64_R11);
      enc.jccLabel(X64_CC_E, this.trapLbl);
      // Count forwarded integer args (excluding tag in rdi)
      let fwdInt = 0;
      let fwdXmm = 0;
      for (let pi = 1; pi < fn.paramCount; pi += 1) {
        let pv = fn.paramValStart + pi;
        if (pv >= 0 && pv < fn.valCount && x64IsXmmVal(mod, fn.valTy[pv])) fwdXmm += 1;
        else fwdInt += 1;
      }
      // Shift integer register args left by 1 (rdi <- rsi, rsi <- rdx, rdx <- rcx, rcx <- r8, r8 <- r9)
      if (fwdInt >= 1) enc.movRR64(X64_RDI, X64_RSI);
      if (fwdInt >= 2) enc.movRR64(X64_RSI, X64_RDX);
      if (fwdInt >= 3) enc.movRR64(X64_RDX, X64_RCX);
      if (fwdInt >= 4) enc.movRR64(X64_RCX, X64_R8);
      if (fwdInt >= 5) enc.movRR64(X64_R8, X64_R9);
      if (fwdInt >= 6) enc.movRM64(X64_R9, X64_RSP, 8);
      if (fwdXmm > 0) enc.movRI32(X64_RAX, fwdXmm if fwdXmm <= 8 else 8);
      else enc.xorRR32(X64_RAX, X64_RAX);
      enc.jmpR64(X64_R11);
      this.fnTextEnd[fnIdx] = enc.pos();
      this.vsSize[this.symFunc[fnIdx]] = (enc.pos() - fnStart) as i64;
      return;
    }

    // Warn if non-REG_SEQ region present (still emit blocks sequentially if possible)
    for (let ri = 0; ri < fn.regCount; ri += 1) {
      if (fn.regKind[ri] != REG_SEQ) {
        x64DiagMsg("warning: non-REG_SEQ region lowered sequentially" as u8*);
        break;
      }
    }

    let ra = x64AllocateFunc(mod, fn);

    // Check if function uses shadow stack (matching c23-mir.ms)
    let isClosureBox = x64BytesStartsWith(fn.namePtr, fn.nameLen, "_lmb_" as usize, 5) ||
      x64BytesStartsWith(fn.namePtr, fn.nameLen, "_fnw_" as usize, 5);
    let hasOwnRetSlot = this.fnHasRetSlot[fnIdx] != 0u8;
    let usesCalleeOrLocalStack = false;
    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        if (op == MIR_OP_STACK_SLOT) {
          let dst = fn.instDstVal[ii];
          let isProm = dst >= 0 && dst < ra.valCount && ra.slotPromoted[dst] != 0u8;
          if (!isProm && fn.instImm64[ii] != (2 as i64) && fn.instImm64[ii] != (3 as i64) && fn.instImm64[ii] != (4 as i64)) {
            usesCalleeOrLocalStack = true;
          }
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
          let ci = this.findFuncIdxById(fn.instExtra[ii]);
          if (ci >= 0 && this.fnHasRetSlot[ci] != 0u8) usesCalleeOrLocalStack = true;
        }
        ii = fn.instNext[ii];
      }
    }
    let usesShadow = hasOwnRetSlot || (!isClosureBox && usesCalleeOrLocalStack);
    let savedSpOff = 0;
    if (usesShadow) {
      // Allocate one extra 16-byte-aligned slot below frameSub for saved __ms_sp
      ra.frameSub = ra.frameSub + 16;
      savedSpOff = ra.calleePushCount * 8 + ra.frameSub;
    }
    this.curUsesShadow = usesShadow;
    this.curSavedSpOff = savedSpOff;

    // ─── Prologue ────────────────────────────────────────────────────────────
    enc.pushR(X64_RBP);
    enc.movRR64(X64_RBP, X64_RSP);
    x64EmitPrologueSaves(enc, ra.calleeMask);
    if (ra.frameSub > 0) enc.subRI64(X64_RSP, ra.frameSub);

    // Lazy init check in ET_REL (transparent to ALL arg/scratch GPRs and XMMs)
    if (!this.isExe) {
      let initedLbl = enc.newLabel();
      enc.movLoadRipSym32(X64_RAX, this.symInited, 0 as i64);
      enc.testRR32(X64_RAX, X64_RAX);
      enc.jccLabel(X64_CC_NE, initedLbl);
      enc.callLabel(this.initFnLbl);
      enc.bindLabel(initedLbl);
    }

    // Load dynamic contiguous linear-memory base pointer into R15 if needed
    if (ra.usesMem) {
      enc.movLoadRipSym64(X64_R15, this.symMemBase, 0 as i64);
    }

    // Save shadow stack pointer if needed
    if (usesShadow) {
      this.emitLoadSp(X64_RAX);
      enc.movMR32(X64_RBP, -savedSpOff, X64_RAX);
    }

    // Copy incoming ABI parameters into their allocated locations (parallel-copy safe)
    this.pc.reset();
    let intIdx = 0;
    let xmmIdx = 0;
    let stkIdx = 0;
    for (let pi = 0; pi < fn.paramCount; pi += 1) {
      let pv = fn.paramValStart + pi;
      if (pv < 0 || pv >= ra.valCount) continue;
      let isF = ra.valIsFloat[pv] != 0u8;
      if (isF) {
        if (xmmIdx < 8) {
          let fk = 3 if ra.valIsVec256[pv] != 0u8 else (2 if ra.valIsVec[pv] != 0u8 else 1);
          this.pc.addKind(ra.valLocKind[pv], ra.valLocIdx[pv], LOC_XMM, abiXmmArgReg(xmmIdx), fk);
          xmmIdx += 1;
        } else {
          stkIdx += 1;
        }
      } else {
        if (intIdx < 6) {
          this.pc.addKind(ra.valLocKind[pv], ra.valLocIdx[pv], LOC_GPR, abiIntArgReg(intIdx), 0);
          intIdx += 1;
        } else {
          stkIdx += 1;
        }
      }
    }
    this.pc.emit(enc, ra.parCopyTmpOff);

    // Load overflow stack parameters from [rbp + 16 + k*8]
    if (stkIdx > 0) {
      let ii2 = 0;
      let xi2 = 0;
      let sk = 0;
      for (let pi = 0; pi < fn.paramCount; pi += 1) {
        let pv = fn.paramValStart + pi;
        if (pv < 0 || pv >= ra.valCount) continue;
        let isF = ra.valIsFloat[pv] != 0u8;
        if (isF) {
          if (xi2 < 8) { xi2 += 1; continue; }
          let srcOff = 16 + sk * 8;
          if (ra.valIsVec[pv] != 0u8) {
            sk += 2;
            enc.movdquXM(X64_XMM14, X64_RBP, srcOff);
            this.storeVecVal(ra, pv, X64_XMM14);
          } else {
            sk += 1;
            if (x64IsF32(mod, fn.valTy[pv])) enc.movssXM(X64_XMM14, X64_RBP, srcOff);
            else enc.movsdXM(X64_XMM14, X64_RBP, srcOff);
            this.storeXmmVal(ra, fn, pv, X64_XMM14);
          }
        } else {
          if (ii2 < 6) { ii2 += 1; continue; }
          let srcOff = 16 + sk * 8;
          sk += 1;
          enc.movRM64(X64_R10, X64_RBP, srcOff);
          this.storeGprVal(ra, pv, X64_R10);
        }
      }
    }

    // ─── Blocks ──────────────────────────────────────────────────────────────
    let bc = fn.blkCount;
    let blkLbl = alloc(((bc + 1) as usize) * 4) as i32*;
    for (let bi = 0; bi < bc; bi += 1) blkLbl[bi] = enc.newLabel();
    let epiLbl = enc.newLabel();

    for (let bi = 0; bi < bc; bi += 1) {
      enc.bindLabel(blkLbl[bi]);
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        this.emitInst(ra, fn, ii);
        if (this.errorCode != 0) return;
        ii = fn.instNext[ii];
      }

      let top = fn.blkTermOp[bi];
      if (top == TERM_JMP) {
        let s0 = fn.blkSucc0[bi];
        this.emitEdgeCopies(ra, fn, s0, fn.blkArg0Start[bi], fn.blkArg0Count[bi]);
        if (s0 != bi + 1) enc.jmpLabel(blkLbl[s0]);
      } else if (top == TERM_BR) {
        let cv = fn.blkCondVal[bi];
        let s0 = fn.blkSucc0[bi];
        let s1 = fn.blkSucc1[bi];
        this.loadGprVal(ra, cv, X64_RAX);
        enc.testRR32(X64_RAX, X64_RAX);
        let a0c = fn.blkArg0Count[bi];
        let a1c = fn.blkArg1Count[bi];
        if (a0c == 0 && a1c == 0) {
          enc.jccLabel(X64_CC_NE, blkLbl[s0]);
          if (s1 != bi + 1) enc.jmpLabel(blkLbl[s1]);
        } else {
          let thenLbl = enc.newLabel();
          enc.jccLabel(X64_CC_NE, thenLbl);
          this.emitEdgeCopies(ra, fn, s1, fn.blkArg1Start[bi], a1c);
          enc.jmpLabel(blkLbl[s1]);
          enc.bindLabel(thenLbl);
          this.emitEdgeCopies(ra, fn, s0, fn.blkArg0Start[bi], a0c);
          if (s0 != bi + 1) enc.jmpLabel(blkLbl[s0]);
        }
      } else if (top == TERM_SWITCH) {
        let cv = fn.blkCondVal[bi];
        let cmp64 = x64IsI64(mod, fn.valTy[cv]);
        let swStart = fn.blkSwitchStart[bi];
        let swCount = fn.blkSwitchCount[bi];
        this.loadGprVal(ra, cv, X64_R10);
        for (let k = 0; k < swCount; k += 1) {
          let cval = fn.switchVals[swStart + k];
          let tgt = fn.switchTargets[swStart + k];
          if (cmp64) {
            enc.movRI64(X64_R11, cval);
            enc.cmpRR64(X64_R10, X64_R11);
          } else {
            enc.cmpRI32(X64_R10, cval as i32);
          }
          enc.jccLabel(X64_CC_E, blkLbl[tgt]);
        }
        let defBlk = fn.blkSucc0[bi];
        if (defBlk != bi + 1) enc.jmpLabel(blkLbl[defBlk]);
      } else if (top == TERM_RET) {
        if (!x64IsVoid(mod, fn.retTy)) {
          let rv = fn.blkRetVal[bi];
          if (x64IsVec(mod, fn.retTy)) {
            this.loadVecVal(ra, rv, X64_XMM0);
          } else if (mirTypeIsFloat(mod, fn.retTy)) {
            this.loadXmmVal(ra, fn, rv, X64_XMM0);
          } else {
            this.loadGprVal(ra, rv, X64_RAX);
          }
        }
        // Jump to epilogue if not the last block
        if (bi != bc - 1) enc.jmpLabel(epiLbl);
      } else if (top == TERM_UNREACHABLE) {
        enc.jmpLabel(this.trapLbl);
      }
    }

    // ─── Epilogue ────────────────────────────────────────────────────────────
    enc.bindLabel(epiLbl);
    if (ra.usesYmm) enc.vzeroupper();
    if (usesShadow) {
      enc.movRM32(X64_R10, X64_RBP, -savedSpOff);
      this.emitStoreSp(X64_R10);
    }
    if (ra.frameSub > 0) enc.addRI64(X64_RSP, ra.frameSub);
    x64EmitEpilogueRestores(enc, ra.calleeMask);
    enc.popR(X64_RBP);
    enc.ret();

    this.fnTextEnd[fnIdx] = enc.pos();
    this.vsSize[this.symFunc[fnIdx]] = (enc.pos() - fnStart) as i64;
  }

  // ─── Finalize ELF64 Executable (ET_EXEC) ───────────────────────────────────
  buildExe(): ByteBuffer {
    let mod = this.mod;
    this.setupLayoutAndSymbols();

    let entryOff = this.emitStartStub();
    this.emitTrapStub();
    this.emitInitStub();
    this.emitIndirectDispatchers();

    for (let i = 0; i < mod.fnCount; i += 1) {
      this.emitFunction(i);
      if (this.errorCode != 0) return new ByteBuffer(0);
    }

    if (this.enc.resolveFixups() != 0) {
      this.fail("unbound internal branch label" as u8*);
      return new ByteBuffer(0);
    }

    let layout = new Elf64ExeLayout(
      this.enc.code.len as i64,
      this.rodata.len as i64,
      this.data.len as i64,
      this.bssSize
    );

    // Patch all RIP-relative / PLT32 relocations directly in .text
    for (let i = 0; i < this.enc.relCount; i += 1) {
      let off = this.enc.relOff[i];
      let sym = this.enc.relSym[i];
      let addend = this.enc.relAddend[i];
      let sec = this.vsSec[sym];
      let symOff = this.vsOff[sym];
      let symVaddr = layout.textVaddr + symOff;
      if (sec == VSYM_RODATA) symVaddr = layout.rodataVaddr + symOff;
      else if (sec == VSYM_DATA) symVaddr = layout.dataVaddr + symOff;
      else if (sec == VSYM_BSS) symVaddr = layout.bssVaddr + symOff;
      let patchVaddr = layout.textVaddr + (off as i64);
      let rel = (symVaddr + addend - patchVaddr) as i32;
      this.enc.patchI32(off, rel);
    }

    // Patch __ms_fn_table entries in .data to absolute function vaddrs
    for (let i = 0; i < mod.fnCount; i += 1) {
      let f = mod.getFunc(i);
      if (f.id < 0 || f.id >= this.fnTableLen) continue;
      let vaddr = layout.textVaddr + (this.fnTextOff[i] as i64);
      let dOff = (this.fnTableDataOff as i32) + f.id * 8;
      let p = this.data.data;
      let lo = (vaddr & (0xffffffff as i64)) as i32;
      let hi = ((vaddr >> (32 as i64)) & (0xffffffff as i64)) as i32;
      p[dOff] = (lo & 0xff) as u8;
      p[dOff + 1] = ((lo >> 8) & 0xff) as u8;
      p[dOff + 2] = ((lo >> 16) & 0xff) as u8;
      p[dOff + 3] = ((lo >> 24) & 0xff) as u8;
      p[dOff + 4] = (hi & 0xff) as u8;
      p[dOff + 5] = ((hi >> 8) & 0xff) as u8;
      p[dOff + 6] = ((hi >> 16) & 0xff) as u8;
      p[dOff + 7] = ((hi >> 24) & 0xff) as u8;
    }

    return buildElf64Exe(this.enc.code, this.rodata, this.data, this.bssSize, entryOff);
  }

  // ─── Finalize ELF64 Relocatable Object (ET_REL) ────────────────────────────
  buildObj(): ByteBuffer {
    let mod = this.mod;
    this.setupLayoutAndSymbols();

    this.emitTrapStub();
    this.emitInitStub();
    this.emitIndirectDispatchers();

    for (let i = 0; i < mod.fnCount; i += 1) {
      this.emitFunction(i);
      if (this.errorCode != 0) return new ByteBuffer(0);
    }

    if (this.enc.resolveFixups() != 0) {
      this.fail("unbound internal branch label" as u8*);
      return new ByteBuffer(0);
    }

    let obj = new Elf64ObjBuilder();
    // Section symbols (STB_LOCAL)
    obj.addSym(0, STB_LOCAL, STT_SECTION, ELF_SEC_TEXT, 0 as i64, 0 as i64);
    obj.addSym(0, STB_LOCAL, STT_SECTION, ELF_SEC_RODATA, 0 as i64, 0 as i64);
    obj.addSym(0, STB_LOCAL, STT_SECTION, ELF_SEC_DATA, 0 as i64, 0 as i64);
    obj.addSym(0, STB_LOCAL, STT_SECTION, ELF_SEC_BSS, 0 as i64, 0 as i64);

    // Map virtual symbols to ELF64 symbols
    let objSymId = alloc(((this.vsCount + 1) as usize) * 4) as i32*;
    for (let i = 0; i < this.vsCount; i += 1) {
      let sec = this.vsSec[i];
      let shndx = SHN_UNDEF;
      if (sec == VSYM_TEXT) shndx = ELF_SEC_TEXT;
      else if (sec == VSYM_RODATA) shndx = ELF_SEC_RODATA;
      else if (sec == VSYM_DATA) shndx = ELF_SEC_DATA;
      else if (sec == VSYM_BSS) shndx = ELF_SEC_BSS;
      let nameOff = obj.addStr(this.vsNamePtr[i], this.vsNameLen[i]);
      objSymId[i] = obj.addSym(
        nameOff,
        this.vsBind[i] as i32,
        this.vsType[i] as i32,
        shndx,
        this.vsOff[i],
        this.vsSize[i]
      );
    }

    // Forward .text relocations
    for (let i = 0; i < this.enc.relCount; i += 1) {
      let off = this.enc.relOff[i] as i64;
      let sym = this.enc.relSym[i];
      let rType = this.enc.relType[i];
      let addend = this.enc.relAddend[i];
      obj.addTextReloc(off, objSymId[sym], rType, addend);
    }

    // Emit R_X86_64_64 relocations in .rela.data for __ms_fn_table entries
    for (let i = 0; i < mod.fnCount; i += 1) {
      let f = mod.getFunc(i);
      if (f.id < 0 || f.id >= this.fnTableLen) continue;
      if (f.linkage == LINK_IMPORT || f.linkage == LINK_EXTERN_C) continue;
      let dOff = this.fnTableDataOff + ((f.id * 8) as i64);
      obj.addDataReloc(dOff, objSymId[this.symFunc[i]], R_X86_64_64, 0 as i64);
    }

    return obj.build(this.enc.code, this.rodata, this.data, this.bssSize);
  }
}

// ─── Public Exports (matching emit/c23-mir.ms & emit/wasm-mir.ms conventions) ─
export function emitElfX64Bytes(mod: MirModule): ByteBuffer {
  let em = new X64MirEmitter(mod, true);
  let buf = em.buildExe();
  if (em.errorCode != 0) return new ByteBuffer(0);
  return buf;
}

export function emitElfX64(mod: MirModule, outPath: String): i32 {
  let em = new X64MirEmitter(mod, true);
  let buf = em.buildExe();
  if (em.errorCode != 0 || buf.len <= 0) return -1;
  return writeFile(outPath.data as usize, outPath.len as usize, buf.data as usize, buf.len as usize);
}

export function emitObjX64(mod: MirModule, outPath: String): i32 {
  let em = new X64MirEmitter(mod, false);
  let buf = em.buildObj();
  if (em.errorCode != 0 || buf.len <= 0) return -1;
  return writeFile(outPath.data as usize, outPath.len as usize, buf.data as usize, buf.len as usize);
}

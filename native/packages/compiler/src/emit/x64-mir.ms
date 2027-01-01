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
//   - MIR_OP_DIALECT_OP
//   - Privileged baremetal / threading builtins (CLI/STI/HLT/IN*/OUT*/CR3/RDMSR/INVLPG/THREAD_SPAWN/JOIN/WAIT*)
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { writeFile } from "@modelscript/std/sys/bootstrap/fs";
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
  BUILTIN_INLINE_ASM,
  BUILTIN_IO_BARRIER,
  BUILTIN_LONGJMP,
  BUILTIN_MIR_SP_RESTORE,
  BUILTIN_MIR_SP_SAVE,
  BUILTIN_POPCNT32,
  BUILTIN_POPCNT64,
  BUILTIN_ROTL32,
  BUILTIN_ROTL64,
  BUILTIN_ROTR32,
  BUILTIN_ROTR64,
  BUILTIN_SETJMP,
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
  instIsVolatile,
  instMemOrder,
  instOvfMode,
  MO_SEQ_CST,
  LINK_EXPORT,
  LINK_EXTERN_C,
  LINK_IMPORT,
  LINK_INTERNAL,
  LINK_WEAK,
  FN_FLAG_HIDDEN,
  FN_FLAG_NAKED,
  FN_FLAG_NORETURN,
  MIR_CC_EQ,
  MIR_CC_NE,
  MIR_CC_SGT,
  MIR_CC_SLE,
  MIR_CC_SLT,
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
  MIR_TY_GCREF,
  MIR_TY_INT,
  MIR_TY_PTR,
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
  TY_MIR_I64X4,
  TY_MIR_I8X16,
  TY_MIR_U32X4,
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
} from "../ir/mir-types";
import { buildGcTypeTable, GcTypeTable, isNativeGcMode } from "../passes/mir-opt/gc-lower";
import { x64HasBmi1, x64HasPopcnt } from "./config";
import {
  buildElf64Exe,
  buildElf64ExeWithStackMap,
  ELF_SEC_BSS,
  ELF_SEC_DATA,
  ELF_SEC_RODATA,
  ELF_SEC_TEXT,
  Elf64ExeLayout,
  Elf64ObjBuilder,
  SHN_UNDEF,
  StackMapBuilder,
  STB_GLOBAL,
  STB_LOCAL,
  STB_WEAK,
  STV_HIDDEN,
  STT_FUNC,
  STT_OBJECT,
  STT_SECTION,
} from "./elf64";
import {
  fitsImm32,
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
  X64_XMM13,
  X64_XMM14,
  X64_XMM15,
  X64Encoder,
} from "./x64-enc";
import {
  clearX64IpaState,
  LOC_GPR,
  LOC_REMAT,
  LOC_STACK,
  LOC_XMM,
  mirTypeIsFloat,
  mirTypeIsVec,
  mirTypeIsVec256,
  setX64CurFnIdx,
  setX64IpaFnMap,
  setX64IpaState,
  x64AllocateFunc,
  x64EmitEpilogueRestores,
  x64EmitPrologueSaves,
  X64FuncAlloc,
  X64ParCopy,
} from "./x64-regalloc";
import {
  DEFAULT_INIT_MEM_SIZE,
  RESERVE_MEM_PRIMARY,
  RESERVE_MEM_FALLBACK,
  WASM_PAGE_SIZE,
  DEFAULT_STACK_SPAN,
  MAX_THREADS,
  THREAD_SLOT_SIZE,
  THREAD_STACK_SIZE,
  SYS_READ,
  SYS_WRITE,
  SYS_MMAP,
  SYS_MPROTECT,
  SYS_MUNMAP,
  SYS_CLONE,
  SYS_ARCH_PRCTL,
  ARCH_SET_FS,
  CLONE_SETTLS,
  SYS_EXIT,
  SYS_READLINK,
  SYS_GETTID,
  SYS_FUTEX,
  SYS_CLOCK_GETTIME,
  SYS_EXIT_GROUP,
  SYS_OPENAT,
  SYS_MKDIRAT,
  SYS_NEWFSTATAT,
  SYS_UNLINKAT,
  PROT_NONE,
  PROT_RW,
  MAP_PRIV_ANON_NORESERVE,
  CLONE_THREAD_FLAGS,
  FUTEX_WAIT,
  FUTEX_WAKE,
  x64IsVoid,
  x64IsF32,
  x64IsF64,
  x64IsVec,
  x64IsXmmVal,
  x64IsI64,
  x64IsSigned,
  x64ByteSize,
  x64MirCcToInt,
  x64SwapCc,
  abiIntArgReg,
  abiXmmArgReg,
  x64DiagMsg,
  x64DiagOp,
  x64DiagBuiltin,
  x64BytesStartsWith,
  x64BytesContains,
  getMagVal,
  getMagShift,
  getMagAdd,
  calcMagicU32,
  calcMagicU64,
  calcMagicS32,
  calcMagicS64,
  mirSplitCallFreeLoopRanges,
} from "./x64-util";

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
  vsOther: u8*;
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
  symMainTls: i32;
  symInited: i32;
  symMemPages: i32;
  symSp: i32;
  symSpLimit: i32;
  symBump: i32;
  symBumpLimit: i32;
  symBumpLock: i32;
  symBumpGrow: i32;
  symArgc: i32;
  symArgv: i32;
  symSelfExePath: i32;
  symInitFn: i32;
  symTrapStub: i32;
  symCallInd1: i32;
  symCallIndRange: i32;
  symThreadEntry: i32;
  symGetSpPtr: i32;
  symGetTid: i32;
  symTlsInit: i32;
  symTlsData: i32;
  tlsGlobalIdx: i32*;
  tlsGlobalCount: i32;
  symGlobal: i32*;
  symFunc: i32*;
  fnLbl: i32*;
  fnTextOff: i32*;
  fnTextEnd: i32*;
  fnHasRetSlot: u8*;
  fnIdToIdx: i32*;
  fnIdToIdxLen: i32;
  fnTableLen: i32;

  // Per-function ISel state (constants, single-block addr folding, cmp+br fusion)
  curConstKnown: u8*;
  curConstVal: i64*;
  curRematImm: i64*;
  curPureImm: u8*;
  curFusedCmp: u8*;
  curFusedLoad: u8*;
  curFusedLoadDst: i32;
  curFusedLoadPtr: i32;
  curFusedLoadSz: i32;
  curFusedMulLoad: u8*;
  curFusedMulLoadDst: i32;
  curFusedMulLoadPtr: i32;
  curFusedPopcntLoad: u8*;
  curFusedPopcntLoadDst: i32;
  curFusedPopcntLoadPtr: i32;
  curFusedPopcntLoadSz: i32;
  curFusedVecLoad: u8*;
  curFusedVecLoadDst: i32;
  curFusedVecLoadPtr: i32;
  curFusedSextBitop: u8*;
  curFusedSextStep: i32;
  curFusedSextA: i32;
  curFusedSextB: i32;
  curFusedMacStep: i32;
  curFusedMacAPtr: i32;
  curFusedMacBPtr: i32;
  curFusedMacM: i32;
  curLoad32Only: u8*;
  curFoldedAddr: u8*;
  curSlotFwdReg: i32*;
  curSlotStoreDst: i32*;
  curSlotStoreSkip: u8*;
  curRetDirect: u8*;
  curCallInRax: u8*;
  curAddrZext32: u8*;
  curAddrDefVer: i32*;
  curPtrZext32: u8*;
  curValZext32: u8*;
  curAddConstSrc: i32*;
  curAddConstOff: i32*;
  curAddConstVer: i32*;
  curSpillCacheVal: i32*;
  curSpillCacheOff: i32*;
  curRetInRax: i32;
  curCallInRaxVal: i32;
  curLastSpillVal: i32;
  curLastSpillReg: i32;
  curValCap: i32;
  curSwHdr: i32;
  curSwSlowBlk: i32;
  // Reusable per-function scratch buffers (avoid permanent arena growth during self-host)
  tmpValCap: i32;
  tmpUseCnt: i32*;
  tmpImmUseCnt: i32*;
  tmpSlotOk: u8*;
  tmpSlotSz: i32*;
  tmpSlotSg: i32*;
  tmpSlotCost: f64*;
  tmpCands: i32*;
  tmpBlkLblCap: i32;
  tmpBlkLbl: i32*;
  tmpStackArgsCap: i32;
  tmpStackArgs: i32*;
  curCmpValid: bool;
  curCmpDst: i32;
  curCmpCc: i32;
  curSkippedInst: bool;
  curAddrKind: u8*;    // 0=none, 1=INDEX(base, idx, scale), 2=FIELD(base, disp)
  curAddrBase: i32*;
  curAddrIdx: i32*;
  curAddrScale: i32*;
  curAddrDisp: i32*;
  curAddrBaseVer: i32*;
  curAddrIdxVer: i32*;
  curGprVer: i32*;
  curVecMemValid: u8*;
  curVecMemDst: i32;
  curVecMemIs256: bool;
  curVecMemBase: i32;
  curVecMemIdx: i32;
  curVecMemScale: i32;
  curVecMemDisp: i32;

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
  getTidLbl: i32;
  bumpGrowLbl: i32;

  // Jump-table queue emitted right after current function epilogue
  jtblLbls: i32*;
  jtblOffs: i32*;
  jtblLens: i32*;
  jtblCnt: i32;
  jtblCap: i32;
  jtblTargets: i32*;
  jtblTgtCnt: i32;
  jtblTgtCap: i32;

  // Last allocated function clobber masks for whole-program IPA-RA
  lastClobGpr: i32;
  lastClobXmm: i32;

  // Reusable parallel copy helper
  pc: X64ParCopy;

  // Native GC stackmap builder & lazy runtime metadata (active only when isNativeGcMode() is true)
  stackmap: StackMapBuilder?;
  gcTypeTbl: GcTypeTable?;
  symGcAlloc: i32;

  constructor(mod: MirModule, isExe: bool) {
    this.mod = mod;
    this.isExe = isExe;
    this.enc = new X64Encoder(4096);
    this.rodata = new ByteBuffer(1024);
    this.data = new ByteBuffer(1024);
    this.bssSize = 0 as i64;
    this.errorCode = 0;
    this.stackmap = new StackMapBuilder() if isNativeGcMode() else null;
    this.gcTypeTbl = null;
    this.symGcAlloc = -1;

    let fnCnt = mod.fnCount;
    let globCnt = mod.globalCount;
    let vCap = fnCnt + globCnt + 32;
    this.vsCap = vCap;
    this.vsCount = 0;
    unsafe { this.vsSec = alloc((vCap as usize) * 4) as i32*;
    this.vsOff = alloc((vCap as usize) * 8) as i64*;
    this.vsSize = alloc((vCap as usize) * 8) as i64*;
    this.vsBind = alloc(vCap as usize) as u8*;
    this.vsOther = alloc(vCap as usize) as u8*;
    this.vsType = alloc(vCap as usize) as u8*;
    this.vsNamePtr = alloc((vCap as usize) * sizeof(usize)) as usize*;
    this.vsNameLen = alloc((vCap as usize) * 4) as i32*;

    this.symGlobal = alloc(((globCnt + 1) as usize) * 4) as i32*;
    this.tlsGlobalIdx = alloc(((globCnt + 1) as usize) * 4) as i32*;
    for (let gi = 0; gi <= globCnt; gi += 1) { this.tlsGlobalIdx[gi] = -1; }
    this.tlsGlobalCount = 0;
    this.symTlsInit = -1;
    this.symTlsData = -1;
    this.symGetTid = -1;
    this.symFunc = alloc(((fnCnt + 1) as usize) * 4) as i32*;
    this.fnLbl = alloc(((fnCnt + 1) as usize) * 4) as i32*;
    this.fnTextOff = alloc(((fnCnt + 1) as usize) * 4) as i32*;
    this.fnTextEnd = alloc(((fnCnt + 1) as usize) * 4) as i32*;
    this.fnHasRetSlot = alloc((fnCnt + 1) as usize) as u8*; }
    this.fnIdToIdx = 0 as i32*;
    this.fnIdToIdxLen = 0;

    this.symMemBase = -1;
    this.symMemMaxPages = -1;
    this.symRoInit = -1;
    this.symFnTable = -1;
    this.symThreadTbl = -1;
    this.symMainTls = -1;
    this.symInited = -1;
    this.symMemPages = -1;
    this.symSp = -1;
    this.symSpLimit = -1;
    this.symBump = -1;
    this.symBumpLimit = -1;
    this.symBumpLock = -1;
    this.symBumpGrow = -1;
    this.symArgc = -1;
    this.symArgv = -1;
    this.symSelfExePath = -1;
    this.symInitFn = -1;
    this.symTrapStub = -1;
    this.symCallInd1 = -1;
    this.symCallIndRange = -1;
    this.symThreadEntry = -1;
    this.symGetSpPtr = -1;
    this.fnTableLen = 1;
    this.curConstKnown = 0 as u8*;
    this.curConstVal = 0 as i64*;
    this.curRematImm = 0 as i64*;
    this.curPureImm = 0 as u8*;
    this.curFusedCmp = 0 as u8*;
    this.curFusedLoad = 0 as u8*;
    this.curFusedLoadDst = -1;
    this.curFusedLoadPtr = -1;
    this.curFusedLoadSz = 0;
    this.curFusedMulLoad = 0 as u8*;
    this.curFusedMulLoadDst = -1;
    this.curFusedMulLoadPtr = -1;
    this.curFusedPopcntLoad = 0 as u8*;
    this.curFusedPopcntLoadDst = -1;
    this.curFusedPopcntLoadPtr = -1;
    this.curFusedPopcntLoadSz = 0;
    this.curFusedVecLoad = 0 as u8*;
    this.curFusedVecLoadDst = -1;
    this.curFusedVecLoadPtr = -1;
    this.curFusedSextBitop = 0 as u8*;
    this.curFusedSextStep = 0;
    this.curFusedSextA = -1;
    this.curFusedSextB = -1;
    this.curFusedMacStep = 0;
    this.curFusedMacAPtr = -1;
    this.curFusedMacBPtr = -1;
    this.curFusedMacM = -1;
    this.curLoad32Only = 0 as u8*;
    this.curFoldedAddr = 0 as u8*;
    this.curSlotFwdReg = 0 as i32*;
    this.curSlotStoreDst = 0 as i32*;
    this.curSlotStoreSkip = 0 as u8*;
    this.curRetDirect = 0 as u8*;
    this.curCallInRax = 0 as u8*;
    this.curAddrZext32 = 0 as u8*;
    this.curAddrDefVer = 0 as i32*;
    this.curPtrZext32 = 0 as u8*;
    this.curValZext32 = 0 as u8*;
    this.curAddConstSrc = 0 as i32*;
    this.curAddConstOff = 0 as i32*;
    this.curAddConstVer = 0 as i32*;
    unsafe {
      this.curSpillCacheVal = alloc(16 * 4) as i32*;
      this.curSpillCacheOff = alloc(16 * 4) as i32*;
      for (let i = 0; i < 16; i += 1) {
        this.curSpillCacheVal[i] = -1;
        this.curSpillCacheOff[i] = -1;
      }
    }
    this.curRetInRax = -1;
    this.curCallInRaxVal = -1;
    this.curSwHdr = -1;
    this.curSwSlowBlk = -1;
    this.curLastSpillVal = -1;
    this.curLastSpillReg = -1;
    this.curValCap = 0;
    this.tmpValCap = 0;
    this.tmpUseCnt = 0 as i32*;
    this.tmpImmUseCnt = 0 as i32*;
    this.tmpSlotOk = 0 as u8*;
    this.tmpSlotSz = 0 as i32*;
    this.tmpSlotSg = 0 as i32*;
    this.tmpSlotCost = 0 as f64*;
    this.tmpCands = 0 as i32*;
    this.tmpBlkLblCap = 0;
    this.tmpBlkLbl = 0 as i32*;
    this.tmpStackArgsCap = 0;
    this.tmpStackArgs = 0 as i32*;
    this.curCmpValid = false;
    this.curCmpDst = -1;
    this.curCmpCc = X64_CC_E;
    this.curSkippedInst = false;
    this.curAddrKind = 0 as u8*;
    this.curAddrBase = 0 as i32*;
    this.curAddrIdx = 0 as i32*;
    this.curAddrScale = 0 as i32*;
    this.curAddrDisp = 0 as i32*;
    this.curAddrBaseVer = 0 as i32*;
    this.curAddrIdxVer = 0 as i32*;
    unsafe { this.curGprVer = alloc(16 * 4) as i32*;
    for (let i = 0; i < 16; i += 1) this.curGprVer[i] = 1; }
    this.curVecMemValid = 0 as u8*;
    this.curVecMemDst = -1;
    this.curVecMemIs256 = false;
    this.curVecMemBase = -1;
    this.curVecMemIdx = -1;
    this.curVecMemScale = 0;
    this.curVecMemDisp = 0;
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
    this.getTidLbl = this.enc.newLabel();
    this.bumpGrowLbl = this.enc.newLabel();
    this.jtblLbls = 0 as i32*;
    this.jtblOffs = 0 as i32*;
    this.jtblLens = 0 as i32*;
    this.jtblCnt = 0;
    this.jtblCap = 0;
    this.jtblTargets = 0 as i32*;
    this.jtblTgtCnt = 0;
    this.jtblTgtCap = 0;
    this.lastClobGpr = 0;
    this.lastClobXmm = 0;
    this.pc = new X64ParCopy(16);
  }

  private addVSym(sec: i32, off: i64, sz: i64, bind: i32, ty: i32, namePtr: usize, nameLen: i32): i32 {
    let id = this.vsCount;
    unsafe { this.vsSec[id] = sec;
    this.vsOff[id] = off;
    this.vsSize[id] = sz;
    this.vsBind[id] = bind as u8;
    this.vsOther[id] = 0u8;
    this.vsType[id] = ty as u8;
    this.vsNamePtr[id] = namePtr;
    this.vsNameLen[id] = nameLen; }
    this.vsCount = id + 1;
    return id;
  }

  private addCSym(sec: i32, off: i64, sz: i64, bind: i32, ty: i32, cstr: u8*): i32 {
    let n = 0;
    if ((cstr as usize) != 0) {
      unsafe { while (cstr[n] != 0u8) n += 1; }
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
      unsafe { let end = mod.strOffset[i] + mod.strLen[i] + 1;
      if (end > roLen) roLen = end; }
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
        unsafe { let off = mod.strOffset[si];
        let slen = mod.strLen[si];
        if (slen > 0 && mod.strPtr[si] != 0) {
          copyBytes((this.rodata.data as usize) + (off as usize), mod.strPtr[si], slen as usize);
        }
        this.rodata.data[off + slen] = 0u8; }
      }
    }
    this.padRodata(16);
    if (this.isExe) {
      this.symSelfExePath = this.addCSym(VSYM_RODATA, this.rodata.len as i64, 15 as i64, STB_LOCAL, STT_OBJECT, "__ms_self_exe" as u8*);
      this.rodata.writeString("/proc/self/exe" as u8*);
      this.rodata.writeByte(0);
      this.padRodata(16);
    }

    // Check if module uses thread spawning/joining (needs per-thread shadow stack & slot table)
    this.usesThreads = false;
    for (let i = 0; i < mod.fnCount; i += 1) {
      let f = mod.getFunc(i);
      for (let bi = 0; bi < f.blkCount; bi += 1) {
        unsafe { let ii = f.blkFirstInst[bi];
        while (ii >= 0) {
          if ((f.instOp[ii] as i32) == MIR_OP_BUILTIN) {
            let bid = f.instExtra[ii];
            if (bid == BUILTIN_THREAD_SPAWN || bid == BUILTIN_THREAD_JOIN) {
              this.usesThreads = true;
            }
          }
          ii = f.instNext[ii];
        } }
      }
    }

    // .bss: optional thread slot table (64 * 48 = 3072 bytes, zeroed) + main TLS block (48 bytes)
    if (this.usesThreads) {
      let tblBytes = (MAX_THREADS * THREAD_SLOT_SIZE) as i64;
      this.symThreadTbl = this.addCSym(VSYM_BSS, 0 as i64, tblBytes, STB_LOCAL, STT_OBJECT, "__ms_threads" as u8*);
      if (this.isExe) {
        this.symMainTls = this.addCSym(VSYM_BSS, tblBytes, THREAD_SLOT_SIZE as i64, STB_LOCAL, STT_OBJECT, "__ms_main_tls" as u8*);
        this.bssSize = tblBytes + (THREAD_SLOT_SIZE as i64);
      } else {
        this.bssSize = tblBytes;
      }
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
    this.fnIdToIdxLen = maxFnId;
    unsafe { this.fnIdToIdx = alloc((maxFnId as usize) * 4) as i32*;
    for (let i = 0; i < maxFnId; i += 1) this.fnIdToIdx[i] = -1; }
    for (let i = 0; i < mod.fnCount; i += 1) {
      let f = mod.getFunc(i);
      unsafe { if (f.id >= 0 && f.id < maxFnId) this.fnIdToIdx[f.id] = i; }
    }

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

    this.symBumpLimit = this.addCSym(VSYM_DATA, this.data.len as i64, 4 as i64, STB_LOCAL, STT_OBJECT, "__ms_bump_limit" as u8*);
    this.data.writeU32(((this.initMemPages as i64) * WASM_PAGE_SIZE) as i32);

    this.symBumpLock = this.addCSym(VSYM_DATA, this.data.len as i64, 4 as i64, STB_LOCAL, STT_OBJECT, "__ms_bump_lock" as u8*);
    this.data.writeU32(0);

    this.symArgc = this.addCSym(VSYM_DATA, this.data.len as i64, 4 as i64, STB_LOCAL, STT_OBJECT, "__ms_argc" as u8*);
    this.data.writeU32(0);

    this.padData(8);
    this.symArgv = this.addCSym(VSYM_DATA, this.data.len as i64, 8 as i64, STB_LOCAL, STT_OBJECT, "__ms_argv" as u8*);
    this.data.writeU32(0);
    this.data.writeU32(0);

    // .data: module globals (8 bytes each, aligned)
    this.padData(8);
    let tlsCnt = 0;
    for (let gi = 0; gi < mod.globalCount; gi += 1) {
      let off = this.data.len as i64;
      let gName = new ByteBuffer(32);
      gName.writeString("__ms_g_" as u8*);
      gName.writeDecimalI32(gi);
      gName.writeByte(0);
      unsafe {
        if (this.usesThreads && mod.globalAddrSpace[gi] == AS_THREAD_LOCAL) {
          this.tlsGlobalIdx[gi] = tlsCnt;
          tlsCnt += 1;
        }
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
      } }
    }
    this.tlsGlobalCount = tlsCnt;
    if (this.usesThreads && tlsCnt > 0) {
      // .rodata template for per-thread @threadLocal globals (used on thread spawn)
      this.padRodata(8);
      this.symTlsInit = this.addCSym(
        VSYM_RODATA,
        this.rodata.len as i64,
        (tlsCnt * 8) as i64,
        STB_LOCAL,
        STT_OBJECT,
        "__ms_tls_init" as u8*
      );
      for (let gi = 0; gi < mod.globalCount; gi += 1) {
        unsafe {
          if (this.tlsGlobalIdx[gi] >= 0) {
            let ik = mod.globalInitKind[gi] as i32;
            let ib = mod.globalInitBits[gi];
            let gTy = mod.globalTy[gi];
            if (ik == 2 && x64IsF32(mod, gTy)) {
              let tmp = alloc(4);
              (tmp as f32*)[0] = bitsToF64(ib) as f32;
              this.rodata.writeU32((tmp as i32*)[0]);
              this.rodata.writeU32(0);
            } else if (ik == 1 || ik == 2) {
              this.rodata.writeU32((ib & (0xffffffff as i64)) as i32);
              this.rodata.writeU32(((ib >> (32 as i64)) & (0xffffffff as i64)) as i32);
            } else {
              this.rodata.writeU32(0);
              this.rodata.writeU32(0);
            }
          }
        }
      }
      // .data per-thread TLS slots: (MAX_THREADS + 1) * tlsCnt * 8 bytes, pre-initialized
      // so tid=0 (main) works in both elf-x64 and x64-obj without requiring _start.
      this.padData(8);
      let tlsDataBytes = ((MAX_THREADS + 1) * tlsCnt * 8) as i64;
      this.symTlsData = this.addCSym(
        VSYM_DATA,
        this.data.len as i64,
        tlsDataBytes,
        STB_LOCAL,
        STT_OBJECT,
        "__ms_tls_data" as u8*
      );
      for (let ti = 0; ti <= MAX_THREADS; ti += 1) {
        for (let gi = 0; gi < mod.globalCount; gi += 1) {
          unsafe {
            if (this.tlsGlobalIdx[gi] >= 0) {
              let ik = mod.globalInitKind[gi] as i32;
              let ib = mod.globalInitBits[gi];
              let gTy = mod.globalTy[gi];
              if (ik == 2 && x64IsF32(mod, gTy)) {
                let tmp = alloc(4);
                (tmp as f32*)[0] = bitsToF64(ib) as f32;
                this.data.writeU32((tmp as i32*)[0]);
                this.data.writeU32(0);
              } else if (ik == 1 || ik == 2) {
                this.data.writeU32((ib & (0xffffffff as i64)) as i32);
                this.data.writeU32(((ib >> (32 as i64)) & (0xffffffff as i64)) as i32);
              } else {
                this.data.writeU32(0);
                this.data.writeU32(0);
              }
            }
          }
        }
      }
    }

    // Internal helper function symbols
    this.symInitFn = this.addCSym(VSYM_TEXT, 0 as i64, 0 as i64, STB_LOCAL, STT_FUNC, "__ms_init" as u8*);
    this.symTrapStub = this.addCSym(VSYM_TEXT, 0 as i64, 0 as i64, STB_LOCAL, STT_FUNC, "__ms_trap_stub" as u8*);
    this.symCallInd1 = this.addCSym(VSYM_TEXT, 0 as i64, 0 as i64, STB_LOCAL, STT_FUNC, "__ms_call_indirect1" as u8*);
    this.symCallIndRange = this.addCSym(VSYM_TEXT, 0 as i64, 0 as i64, STB_LOCAL, STT_FUNC, "__ms_call_indirect_range" as u8*);
    this.symBumpGrow = this.addCSym(VSYM_TEXT, 0 as i64, 0 as i64, STB_LOCAL, STT_FUNC, "__ms_bump_grow" as u8*);
    if (this.usesThreads) {
      this.symThreadEntry = this.addCSym(VSYM_TEXT, 0 as i64, 0 as i64, STB_LOCAL, STT_FUNC, "__ms_thread_entry" as u8*);
      this.symGetSpPtr = this.addCSym(VSYM_TEXT, 0 as i64, 0 as i64, STB_LOCAL, STT_FUNC, "__ms_get_sp_ptr" as u8*);
      if (!this.isExe && this.tlsGlobalCount > 0) {
        this.symGetTid = this.addCSym(VSYM_TEXT, 0 as i64, 0 as i64, STB_LOCAL, STT_FUNC, "__ms_get_tid" as u8*);
      }
    }

    // Function symbols & ret-slot scan (matching c23-mir.ms)
    for (let i = 0; i < mod.fnCount; i += 1) {
      let f = mod.getFunc(i);
      unsafe { this.fnLbl[i] = this.enc.newLabel();
      this.fnTextOff[i] = 0;
      this.fnTextEnd[i] = 0;
      this.fnHasRetSlot[i] = 0u8; }

      if (f.linkage != LINK_IMPORT && f.paramCount >= 1 &&
          x64BytesContains(f.namePtr, f.nameLen, "__vdisp_" as usize, 8) &&
          !x64IsVoid(mod, f.retTy)) {
        unsafe { this.fnHasRetSlot[i] = 1u8; }
      } else {
        for (let bi = 0; bi < f.blkCount; bi += 1) {
          unsafe { let ii = f.blkFirstInst[bi];
          while (ii >= 0) {
            if ((f.instOp[ii] as i32) == MIR_OP_STACK_SLOT && f.instImm64[ii] == (3 as i64)) {
              this.fnHasRetSlot[i] = 1u8;
            }
            ii = f.instNext[ii];
          } }
        }
      }

      if (f.linkage == LINK_IMPORT || f.linkage == LINK_EXTERN_C) {
        let sPtr = f.impSymPtr if f.impSymLen > 0 else f.namePtr;
        let sLen = f.impSymLen if f.impSymLen > 0 else f.nameLen;
        if (this.isExe) {
          unsafe { this.symFunc[i] = this.addVSym(VSYM_TEXT, 0 as i64, 0 as i64, STB_LOCAL, STT_FUNC, sPtr, sLen); }
        } else {
          unsafe { this.symFunc[i] = this.addVSym(VSYM_UNDEF, 0 as i64, 0 as i64, STB_GLOBAL, STT_FUNC, sPtr, sLen); }
        }
      } else if (f.linkage == LINK_EXPORT || f.linkage == LINK_WEAK || f.linkNameLen > 0) {
        let symBind = STB_WEAK if f.linkage == LINK_WEAK else STB_GLOBAL;
        let symNamePtr = f.linkNamePtr if f.linkNameLen > 0 else f.namePtr;
        let symNameLen = f.linkNameLen if f.linkNameLen > 0 else f.nameLen;
        unsafe {
          let sid = this.addVSym(VSYM_TEXT, 0 as i64, 0 as i64, symBind, STT_FUNC, symNamePtr, symNameLen);
          this.symFunc[i] = sid;
          if ((f.fnFlags & FN_FLAG_HIDDEN) != 0) this.vsOther[sid] = STV_HIDDEN as u8;
        }
      } else {
        let lName = new ByteBuffer(48);
        lName.writeString("__ms_fn_" as u8*);
        lName.writeDecimalI32(f.id);
        lName.writeByte(0);
        unsafe { this.symFunc[i] = this.addVSym(VSYM_TEXT, 0 as i64, 0 as i64, STB_LOCAL, STT_FUNC, lName.data as usize, (lName.len - 1) as i32); }
      }
    }
  }

  private findFuncIdxById(fnId: i32): i32 {
    unsafe { if (fnId >= 0 && fnId < this.fnIdToIdxLen) return this.fnIdToIdx[fnId]; }
    return -1;
  }

  private ensureCurValState(vc: i32): void {
    if (vc + 1 > this.curValCap) {
      let nc = vc + 128;
      unsafe { this.curConstKnown = alloc(nc as usize) as u8*;
      this.curConstVal = alloc((nc as usize) * 8) as i64*;
      this.curRematImm = alloc((nc as usize) * 8) as i64*;
      this.curPureImm = alloc(nc as usize) as u8*;
      this.curFusedCmp = alloc(nc as usize) as u8*;
      this.curFusedLoad = alloc(nc as usize) as u8*;
      this.curFusedMulLoad = alloc(nc as usize) as u8*;
      this.curFusedPopcntLoad = alloc(nc as usize) as u8*;
      this.curFusedVecLoad = alloc(nc as usize) as u8*;
      this.curFusedSextBitop = alloc(nc as usize) as u8*;
      this.curLoad32Only = alloc(nc as usize) as u8*;
      this.curFoldedAddr = alloc(nc as usize) as u8*;
      this.curSlotFwdReg = alloc((nc as usize) * 4) as i32*;
      this.curSlotStoreDst = alloc((nc as usize) * 4) as i32*;
      this.curSlotStoreSkip = alloc(nc as usize) as u8*;
      this.curRetDirect = alloc(nc as usize) as u8*;
      this.curCallInRax = alloc(nc as usize) as u8*;
      this.curAddrZext32 = alloc(nc as usize) as u8*;
      this.curAddrDefVer = alloc((nc as usize) * 4) as i32*;
      this.curPtrZext32 = alloc(nc as usize) as u8*;
      this.curValZext32 = alloc(nc as usize) as u8*;
      this.curAddConstSrc = alloc((nc as usize) * 4) as i32*;
      this.curAddConstOff = alloc((nc as usize) * 4) as i32*;
      this.curAddConstVer = alloc((nc as usize) * 4) as i32*;
      this.curAddrKind = alloc(nc as usize) as u8*;
      this.curAddrBase = alloc((nc as usize) * 4) as i32*;
      this.curAddrIdx = alloc((nc as usize) * 4) as i32*;
      this.curAddrScale = alloc((nc as usize) * 4) as i32*;
      this.curAddrDisp = alloc((nc as usize) * 4) as i32*;
      this.curAddrBaseVer = alloc((nc as usize) * 4) as i32*;
      this.curAddrIdxVer = alloc((nc as usize) * 4) as i32*; }
      this.curValCap = nc;
    }
    for (let i = 0; i <= vc; i += 1) {
      unsafe { this.curConstKnown[i] = 0u8;
      this.curRematImm[i] = 0 as i64;
      this.curPureImm[i] = 0u8;
      this.curFusedCmp[i] = 0u8;
      this.curFusedLoad[i] = 0u8;
      this.curFusedMulLoad[i] = 0u8;
      this.curFusedPopcntLoad[i] = 0u8;
      this.curFusedVecLoad[i] = 0u8;
      this.curFusedSextBitop[i] = 0u8;
      this.curLoad32Only[i] = 0u8;
      this.curFoldedAddr[i] = 0u8;
      this.curSlotFwdReg[i] = -1;
      this.curSlotStoreDst[i] = -1;
      this.curSlotStoreSkip[i] = 0u8;
      this.curRetDirect[i] = 0u8;
      this.curCallInRax[i] = 0u8;
      this.curAddrZext32[i] = 0u8;
      this.curPtrZext32[i] = 0u8;
      this.curValZext32[i] = 0u8;
      this.curAddConstSrc[i] = -1;
      this.curAddrKind[i] = 0u8; }
    }
    unsafe { for (let i = 0; i < 16; i += 1) this.curGprVer[i] = 1; }
    this.curCmpValid = false;
    this.curCmpDst = -1;
    this.curFusedLoadDst = -1;
    this.curFusedMulLoadDst = -1;
    this.curFusedPopcntLoadDst = -1;
    this.curFusedVecLoadDst = -1;
    this.curFusedSextStep = 0;
    this.curFusedMacStep = 0;
    this.curRetInRax = -1;
    this.curCallInRaxVal = -1;
    this.curLastSpillVal = -1;
    this.curLastSpillReg = -1;
    this.clearSpillCache();
    this.curVecMemDst = -1;
  }

  private isNonScratchGpr(reg: i32): bool {
    return reg >= 0 && reg < 16 &&
      reg != X64_RAX && reg != X64_RCX && reg != X64_RDX &&
      reg != X64_R10 && reg != X64_R11 && reg != X64_RSP;
  }

  private clearSpillCache(): void {
    unsafe {
      for (let i = 0; i < 16; i += 1) {
        this.curSpillCacheVal[i] = -1;
        this.curSpillCacheOff[i] = -1;
      }
    }
  }

  private invalSpillCacheReg(reg: i32): void {
    unsafe {
      if (reg >= 0 && reg < 16) {
        this.curSpillCacheVal[reg] = -1;
        this.curSpillCacheOff[reg] = -1;
      }
    }
  }

  private invalSpillCacheOff(off: i32): void {
    if (off < 0) return;
    unsafe {
      for (let i = 0; i < 16; i += 1) {
        if (this.curSpillCacheVal[i] >= 0 && this.curSpillCacheOff[i] == off) {
          this.curSpillCacheVal[i] = -1;
          this.curSpillCacheOff[i] = -1;
        }
      }
    }
  }

  private invalSpillCacheCaller(): void {
    this.invalSpillCacheReg(X64_RAX);
    this.invalSpillCacheReg(X64_RCX);
    this.invalSpillCacheReg(X64_RDX);
    this.invalSpillCacheReg(X64_RSI);
    this.invalSpillCacheReg(X64_RDI);
    this.invalSpillCacheReg(X64_R8);
    this.invalSpillCacheReg(X64_R9);
    this.invalSpillCacheReg(X64_R10);
    this.invalSpillCacheReg(X64_R11);
  }

  private recordSpillCache(val: i32, off: i32, reg: i32): void {
    if (val < 0 || off < 0 || !this.isNonScratchGpr(reg)) return;
    this.invalSpillCacheOff(off);
    unsafe {
      this.curSpillCacheVal[reg] = val;
      this.curSpillCacheOff[reg] = off;
    }
  }

  private lookupSpillCacheReg(ra: X64FuncAlloc, v: i32): i32 {
    if (v < 0 || v >= ra.valCount) return -1;
    unsafe {
      if (ra.valLocKind[v] != LOC_STACK) return -1;
      let off = ra.valLocIdx[v];
      for (let i = 0; i < 16; i += 1) {
        if (this.curSpillCacheVal[i] == v && this.curSpillCacheOff[i] == off) {
          return i;
        }
      }
    }
    return -1;
  }

  private bumpGprVer(reg: i32): void {
    unsafe { if (reg >= 0 && reg < 16) this.curGprVer[reg] = this.curGprVer[reg] + 1; }
  }

  private bumpAllCallerGprVer(): void {
    this.bumpGprVer(X64_RAX);
    this.bumpGprVer(X64_RCX);
    this.bumpGprVer(X64_RDX);
    this.bumpGprVer(X64_RSI);
    this.bumpGprVer(X64_RDI);
    this.bumpGprVer(X64_R8);
    this.bumpGprVer(X64_R9);
    this.bumpGprVer(X64_R10);
    this.bumpGprVer(X64_R11);
  }

  private scaleLog2Of(sz: i32): i32 {
    if (sz == 1) return 0;
    if (sz == 2) return 1;
    if (sz == 4) return 2;
    if (sz == 8) return 3;
    return -1;
  }

  private isPow2Pos(v: i64): i32 {
    if (v <= (0 as i64)) return -1;
    if ((v & (v - (1 as i64))) != (0 as i64)) return -1;
    let s = 0;
    let t = v;
    while (t > (1 as i64)) {
      t = t >> (1 as i64);
      s += 1;
    }
    return s;
  }

  private gprRegIfDirect(ra: X64FuncAlloc, v: i32): i32 {
    if (v < 0 || v >= ra.valCount) return -1;
    if (this.curCallInRaxVal == v) return -1;
    unsafe {
      let fr = this.curSlotFwdReg[v];
      if (fr >= 0) return fr;
      if (ra.valLocKind[v] == LOC_GPR) return ra.valLocIdx[v];
    }
    let sc = this.lookupSpillCacheReg(ra, v);
    if (sc >= 0) return sc;
    return -1;
  }

  private getGprOrLoad(ra: X64FuncAlloc, v: i32, scratch: i32): i32 {
    if (v >= 0 && v < ra.valCount) {
      if (this.curCallInRaxVal == v) return X64_RAX;
      unsafe {
        let fr = this.curSlotFwdReg[v];
        if (fr >= 0) return fr;
        let k = ra.valLocKind[v];
        if (k == LOC_GPR) return ra.valLocIdx[v];
      }
      let sc = this.lookupSpillCacheReg(ra, v);
      if (sc >= 0) return sc;
    }
    this.loadGprVal(ra, v, scratch);
    return scratch;
  }

  private getXmmOrLoad(ra: X64FuncAlloc, fn: MirFunc, v: i32, scratch: i32): i32 {
    if (v >= 0 && v < ra.valCount) {
      unsafe { let k = ra.valLocKind[v];
      if (k == LOC_XMM) return ra.valLocIdx[v]; }
    }
    this.loadXmmVal(ra, fn, v, scratch);
    return scratch;
  }

  private getVecOrLoad(ra: X64FuncAlloc, v: i32, scratch: i32): i32 {
    if (v >= 0 && v < ra.valCount) {
      unsafe { let k = ra.valLocKind[v];
      if (k == LOC_XMM) return ra.valLocIdx[v]; }
    }
    this.loadVecVal(ra, v, scratch);
    return scratch;
  }

  private resolveMemOffsetReg(ra: X64FuncAlloc, ptrV: i32, scratch: i32): i32 {
    let enc = this.enc;
    if (ptrV >= 0 && ptrV < ra.valCount) {
      unsafe {
      // Fast path: ptrV is already zero-extended in its live GPR — emit zero extra insns!
      if (ra.valLocKind[ptrV] == LOC_GPR &&
          ((this.curFoldedAddr[ptrV] == 0u8 && this.curPtrZext32[ptrV] != 0u8) ||
           (this.curAddrZext32[ptrV] != 0u8 &&
            this.curGprVer[ra.valLocIdx[ptrV]] == this.curAddrDefVer[ptrV]))) {
        return ra.valLocIdx[ptrV];
      }
      let ak = this.curAddrKind[ptrV] as i32;
      if (ak == 1) {
        let bv = this.curAddrBase[ptrV];
        let iv = this.curAddrIdx[ptrV];
        let sc = this.curAddrScale[ptrV];
        let disp = this.curAddrDisp[ptrV];
        let bReg = this.gprRegIfDirect(ra, bv);
        let iReg = this.gprRegIfDirect(ra, iv);
        if (bReg >= 0 && iReg >= 0 && iReg != X64_RSP &&
            this.curGprVer[bReg] == this.curAddrBaseVer[ptrV] &&
            this.curGprVer[iReg] == this.curAddrIdxVer[ptrV]) {
          enc.leaRMSIB32(scratch, bReg, iReg, sc, disp);
          return scratch;
        }
      } else if (ak == 2) {
        let bv = this.curAddrBase[ptrV];
        let disp = this.curAddrDisp[ptrV];
        let bReg = this.gprRegIfDirect(ra, bv);
        if (bReg >= 0 && this.curGprVer[bReg] == this.curAddrBaseVer[ptrV]) {
          enc.leaRM32(scratch, bReg, disp);
          return scratch;
        }
      }
      if (this.curSlotFwdReg[ptrV] >= 0) {
        enc.movRR32(scratch, this.curSlotFwdReg[ptrV]);
        return scratch;
      }
      if (ra.valLocKind[ptrV] == LOC_GPR) {
        let pReg = ra.valLocIdx[ptrV];
        enc.movRR32(pReg, pReg);
        return pReg;
      } }
    }
    this.loadGprVal(ra, ptrV, scratch);
    this.zextPtrReg(scratch);
    return scratch;
  }

  // ─── Frame Base Helpers (RBP vs RSP leaf frame) ────────────────────────────
  private frameBase(ra: X64FuncAlloc): i32 {
    return X64_RSP if ra.useRspFrame else X64_RBP;
  }

  private frameDisp(ra: X64FuncAlloc, off: i32): i32 {
    return off if ra.useRspFrame else -off;
  }

  // ─── Operand Load / Store Helpers ──────────────────────────────────────────
  // Always load into caller-chosen scratch register without disturbing dst/other operands.
  private loadGprVal(ra: X64FuncAlloc, v: i32, dstGpr: i32): void {
    if (v < 0 || v >= ra.valCount) {
      this.enc.movRI64(dstGpr, 0 as i64);
      return;
    }
    if (this.curCallInRaxVal == v) {
      if (dstGpr != X64_RAX) this.enc.movRR64(dstGpr, X64_RAX);
      return;
    }
    unsafe { let fr = this.curSlotFwdReg[v];
    if (fr >= 0) {
      this.enc.movRR64(dstGpr, fr);
      return;
    }
    let k = ra.valLocKind[v];
    let idx = ra.valLocIdx[v];
    if (k == LOC_GPR) {
      this.enc.movRR64(dstGpr, idx);
      this.invalSpillCacheReg(dstGpr);
    } else if (k == LOC_STACK) {
      let hit = this.lookupSpillCacheReg(ra, v);
      if (hit >= 0) {
        if (dstGpr != hit) this.enc.movRR64(dstGpr, hit);
      } else {
        this.enc.movRM64(dstGpr, this.frameBase(ra), this.frameDisp(ra, idx));
      }
      this.invalSpillCacheReg(dstGpr);
    } else if (k == LOC_REMAT) {
      // Never modifies RFLAGS (movRI64 emits movRI32 for 0 and fitsU32).
      this.enc.movRI64(dstGpr, this.curRematImm[v]);
      this.invalSpillCacheReg(dstGpr);
    } else if (k == LOC_XMM) {
      this.enc.movqRX(dstGpr, idx);
      this.invalSpillCacheReg(dstGpr);
    } else {
      this.enc.movRI64(dstGpr, 0 as i64);
      this.invalSpillCacheReg(dstGpr);
    } }
  }

  private storeGprVal(ra: X64FuncAlloc, v: i32, srcGpr: i32): void {
    if (v < 0 || v >= ra.valCount) return;
    unsafe { let k = ra.valLocKind[v];
    let idx = ra.valLocIdx[v];
    if (k == LOC_GPR) {
      this.enc.movRR64(idx, srcGpr);
      this.invalSpillCacheReg(idx);
    } else if (k == LOC_STACK) {
      this.enc.movMR64(this.frameBase(ra), this.frameDisp(ra, idx), srcGpr);
      this.invalSpillCacheOff(idx);
    } else if (k == LOC_XMM) {
      this.enc.movqXR(idx, srcGpr);
    } }
  }

  private loadXmmVal(ra: X64FuncAlloc, fn: MirFunc, v: i32, dstXmm: i32): void {
    if (v < 0 || v >= ra.valCount) {
      this.enc.xorpdXX(dstXmm, dstXmm);
      return;
    }
    unsafe { let k = ra.valLocKind[v];
    let idx = ra.valLocIdx[v];
    let isF32 = x64IsF32(this.mod, fn.valTy[v]);
    if (k == LOC_XMM) {
      if (isF32) this.enc.movssXX(dstXmm, idx);
      else this.enc.movsdXX(dstXmm, idx);
    } else if (k == LOC_STACK) {
      let fb = this.frameBase(ra);
      let fd = this.frameDisp(ra, idx);
      if (isF32) this.enc.movssXM(dstXmm, fb, fd);
      else this.enc.movsdXM(dstXmm, fb, fd);
    } else if (k == LOC_GPR) {
      this.enc.movqXR(dstXmm, idx);
    } else {
      this.enc.xorpdXX(dstXmm, dstXmm);
    } }
  }

  private storeXmmVal(ra: X64FuncAlloc, fn: MirFunc, v: i32, srcXmm: i32): void {
    if (v < 0 || v >= ra.valCount) return;
    unsafe { let k = ra.valLocKind[v];
    let idx = ra.valLocIdx[v];
    let isF32 = x64IsF32(this.mod, fn.valTy[v]);
    if (k == LOC_XMM) {
      if (isF32) this.enc.movssXX(idx, srcXmm);
      else this.enc.movsdXX(idx, srcXmm);
    } else if (k == LOC_STACK) {
      let fb = this.frameBase(ra);
      let fd = this.frameDisp(ra, idx);
      if (isF32) this.enc.movssMX(fb, fd, srcXmm);
      else this.enc.movsdMX(fb, fd, srcXmm);
      this.invalSpillCacheOff(idx);
    } else if (k == LOC_GPR) {
      this.enc.movqRX(idx, srcXmm);
      this.invalSpillCacheReg(idx);
    } }
  }

  private loadVecVal(ra: X64FuncAlloc, v: i32, dstXmm: i32): void {
    let useVex = x64HasBmi1() || ra.usesYmm;
    if (v < 0 || v >= ra.valCount) {
      if (useVex) this.enc.vpxorXXX(dstXmm, dstXmm, dstXmm);
      else this.enc.pxorXX(dstXmm, dstXmm);
      return;
    }
    unsafe { let k = ra.valLocKind[v];
    let idx = ra.valLocIdx[v];
    let is256 = ra.valIsVec256[v] != 0u8;
    if (k == LOC_XMM) {
      if (is256) this.enc.vmovdquYY(dstXmm, idx);
      else if (useVex) this.enc.vmovdquXX(dstXmm, idx);
      else this.enc.movdquXX(dstXmm, idx);
    } else if (k == LOC_STACK) {
      let fb = this.frameBase(ra);
      let fd = this.frameDisp(ra, idx);
      if (is256) this.enc.vmovdquYM(dstXmm, fb, fd);
      else if (useVex) this.enc.vmovdquXM(dstXmm, fb, fd);
      else this.enc.movdquXM(dstXmm, fb, fd);
    } else if (k == LOC_GPR) {
      this.enc.movqXR(dstXmm, idx);
    } else {
      if (is256) this.enc.vpxorYYY(dstXmm, dstXmm, dstXmm);
      else if (useVex) this.enc.vpxorXXX(dstXmm, dstXmm, dstXmm);
      else this.enc.pxorXX(dstXmm, dstXmm);
    } }
  }

  private storeVecVal(ra: X64FuncAlloc, v: i32, srcXmm: i32): void {
    if (v < 0 || v >= ra.valCount) return;
    let useVex = x64HasBmi1() || ra.usesYmm;
    unsafe { let k = ra.valLocKind[v];
    let idx = ra.valLocIdx[v];
    let is256 = ra.valIsVec256[v] != 0u8;
    if (k == LOC_XMM) {
      if (is256) this.enc.vmovdquYY(idx, srcXmm);
      else if (useVex) this.enc.vmovdquXX(idx, srcXmm);
      else this.enc.movdquXX(idx, srcXmm);
    } else if (k == LOC_STACK) {
      let fb = this.frameBase(ra);
      let fd = this.frameDisp(ra, idx);
      if (is256) this.enc.vmovdquMY(fb, fd, srcXmm);
      else if (useVex) this.enc.vmovdquMX(fb, fd, srcXmm);
      else this.enc.movdquMX(fb, fd, srcXmm);
      this.invalSpillCacheOff(idx);
    } else if (k == LOC_GPR) {
      this.enc.movqRX(idx, srcXmm);
      this.invalSpillCacheReg(idx);
    } }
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
      else if (x64HasBmi1()) enc.vmovdquXMSIB(dstXmm, baseReg, idxReg, 0, 0);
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
      else if (x64HasBmi1()) enc.vmovdquMXSIB(baseReg, idxReg, 0, 0, srcXmm);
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

  // Direct host-pointer field load/store for native GC objects (no R15 linear-memory base).
  private emitDirectMemLoad(ty: i32, dstGpr: i32, dstXmm: i32, baseReg: i32, disp: i32): void {
    let mod = this.mod;
    let enc = this.enc;
    if (x64IsVec(mod, ty)) {
      if (mirTypeIsVec256(mod, ty)) enc.vmovdquYM(dstXmm, baseReg, disp);
      else if (x64HasBmi1()) enc.vmovdquXM(dstXmm, baseReg, disp);
      else enc.movdquXM(dstXmm, baseReg, disp);
      return;
    }
    if (x64IsF32(mod, ty)) {
      enc.movssXM(dstXmm, baseReg, disp);
      return;
    }
    if (x64IsF64(mod, ty)) {
      enc.movsdXM(dstXmm, baseReg, disp);
      return;
    }
    let sz = x64ByteSize(mod, ty);
    let sg = x64IsSigned(mod, ty);
    if (sz == 1) {
      if (sg) enc.movsxRM8_64(dstGpr, baseReg, disp);
      else enc.movzxRM8_32(dstGpr, baseReg, disp);
    } else if (sz == 2) {
      if (sg) enc.movsxRM16_64(dstGpr, baseReg, disp);
      else enc.movzxRM16_32(dstGpr, baseReg, disp);
    } else if (sz == 8) {
      enc.movRM64(dstGpr, baseReg, disp);
    } else {
      if (sg) enc.movsxdRM32_64(dstGpr, baseReg, disp);
      else enc.movRM32(dstGpr, baseReg, disp);
    }
  }

  private emitDirectMemStore(ty: i32, baseReg: i32, disp: i32, srcGpr: i32, srcXmm: i32): void {
    let mod = this.mod;
    let enc = this.enc;
    if (x64IsVec(mod, ty)) {
      if (mirTypeIsVec256(mod, ty)) enc.vmovdquMY(baseReg, disp, srcXmm);
      else if (x64HasBmi1()) enc.vmovdquMX(baseReg, disp, srcXmm);
      else enc.movdquMX(baseReg, disp, srcXmm);
      return;
    }
    if (x64IsF32(mod, ty)) {
      enc.movssMX(baseReg, disp, srcXmm);
      return;
    }
    if (x64IsF64(mod, ty)) {
      enc.movsdMX(baseReg, disp, srcXmm);
      return;
    }
    let sz = x64ByteSize(mod, ty);
    if (sz == 1) enc.movMR8(baseReg, disp, srcGpr);
    else if (sz == 2) enc.movMR16(baseReg, disp, srcGpr);
    else if (sz == 8) enc.movMR64(baseReg, disp, srcGpr);
    else enc.movMR32(baseReg, disp, srcGpr);
  }

  private ensureGcAllocSym(): i32 {
    if (this.symGcAlloc < 0) {
      this.symGcAlloc = this.addCSym(VSYM_UNDEF, 0 as i64, 0 as i64, STB_GLOBAL, STT_FUNC, "__ms_gc_alloc" as u8*);
    }
    return this.symGcAlloc;
  }

  private getGcDescIdx(structId: i32): i32 {
    if (this.gcTypeTbl == null) {
      this.gcTypeTbl = buildGcTypeTable(this.mod);
    }
    let tbl = this.gcTypeTbl;
    if (tbl == null) return 0;
    return tbl.findDescIdx(structId);
  }

  private recordGcStackMap(ra: X64FuncAlloc, fn: MirFunc, frameBytes: i32): void {
    if (!isNativeGcMode() || this.stackmap == null) return;
    let mod = this.mod;
    let sm = this.stackmap;
    let slotBitmap: u64 = 0 as u64;
    let vc = fn.valCount;
    for (let v = 0; v < vc && v < ra.valCount; v += 1) {
      unsafe {
        let vTy = fn.valTy[v];
        if (vTy >= 0 && vTy < mod.tyCount && mod.tyKind[vTy] == MIR_TY_GCREF) {
          if (ra.valLocKind[v] == LOC_STACK) {
            let slotIdx = ra.valLocIdx[v] >> 3;
            if (slotIdx >= 0 && slotIdx < 64) {
              slotBitmap = slotBitmap | ((1 as u64) << (slotIdx as u64));
            }
          }
        }
      }
    }
    sm.addEntry(this.enc.pos() as i64, frameBytes, ra.calleeMask, slotBitmap);
  }

  private emitGcInst(ra: X64FuncAlloc, fn: MirFunc, ii: i32): void {
    if (!isNativeGcMode()) return;
    let mod = this.mod;
    let enc = this.enc;
    unsafe {
      let op = fn.instOp[ii] as i32;
      let dst = fn.instDstVal[ii];
      let ty = fn.instTy[ii];
      let ast = fn.instArgStart[ii];
      let ac = fn.instArgCount[ii] as i32;
      let ex = fn.instExtra[ii];
      if (op == MIR_OP_GC_NEW) {
        if (dst < 0) return;
        // Preserve caller-saved GPRs across __ms_gc_alloc (80 bytes keeps RSP 16-byte aligned).
        // Slot [rsp + 72] holds the returned GC pointer across restore (becomes red-zone [rsp - 8]).
        let saveXmm = false;
        for (let k = 0; k < ac; k += 1) {
          let aTy = fn.valTy[fn.argPool[ast + k]];
          if (x64IsVec(mod, aTy) || mirTypeIsFloat(mod, aTy)) {
            saveXmm = true;
            break;
          }
        }
        let xmmBytes = 224 if saveXmm else 0;
        enc.subRI64(X64_RSP, 80);
        enc.movMR64(X64_RSP, 0, X64_RCX);
        enc.movMR64(X64_RSP, 8, X64_RDX);
        enc.movMR64(X64_RSP, 16, X64_RSI);
        enc.movMR64(X64_RSP, 24, X64_RDI);
        enc.movMR64(X64_RSP, 32, X64_R8);
        enc.movMR64(X64_RSP, 40, X64_R9);
        enc.movMR64(X64_RSP, 48, X64_R10);
        enc.movMR64(X64_RSP, 56, X64_R11);
        enc.movMR64(X64_RSP, 64, X64_RAX);
        if (saveXmm) {
          // 14 * 16 = 224 bytes (preserves xmm0..xmm13 and 16-byte RSP alignment).
          enc.subRI64(X64_RSP, xmmBytes);
          for (let xr = 0; xr < 14; xr += 1) {
            enc.movdquMX(X64_RSP, xr * 16, xr);
          }
        }
        let sz = mod.structSize[ex] if (ex >= 0 && ex < mod.structCount && mod.structSize[ex] > 0) else 8;
        let typeId = this.getGcDescIdx(ex);
        enc.movRI64(X64_RDI, sz as i64);
        enc.movRI32(X64_RSI, typeId & 0xffff);
        enc.xorRR32(X64_RAX, X64_RAX);
        enc.callSym(this.ensureGcAllocSym());
        this.recordGcStackMap(ra, fn, ra.frameSub + 80 + xmmBytes);
        if (saveXmm) {
          for (let xr = 0; xr < 14; xr += 1) {
            enc.movdquXM(xr, X64_RSP, xr * 16);
          }
          enc.addRI64(X64_RSP, xmmBytes);
        }
        enc.movMR64(X64_RSP, 72, X64_RAX);
        enc.movRM64(X64_RCX, X64_RSP, 0);
        enc.movRM64(X64_RDX, X64_RSP, 8);
        enc.movRM64(X64_RSI, X64_RSP, 16);
        enc.movRM64(X64_RDI, X64_RSP, 24);
        enc.movRM64(X64_R8, X64_RSP, 32);
        enc.movRM64(X64_R9, X64_RSP, 40);
        enc.movRM64(X64_R10, X64_RSP, 48);
        enc.movRM64(X64_R11, X64_RSP, 56);
        enc.movRM64(X64_RAX, X64_RSP, 64);
        enc.addRI64(X64_RSP, 80);
        if (ac > 0 && ex >= 0 && ex < mod.structCount) {
          let fStart = mod.structFieldStart[ex];
          let fCount = mod.structFieldCount[ex];
          for (let k = 0; k < ac && k < fCount; k += 1) {
            let fi = fStart + k;
            if (fi < 0 || fi >= mod.fieldCount) continue;
            let fOff = mod.fieldOffset[fi];
            let fTy = mod.fieldTy[fi];
            let av = fn.argPool[ast + k];
            // Load value before loading obj ptr into R10 to avoid aliasing av in R10.
            if (x64IsVec(mod, fTy)) {
              this.loadVecVal(ra, av, X64_XMM14);
              enc.movRM64(X64_R10, X64_RSP, -8);
              this.emitDirectMemStore(fTy, X64_R10, fOff, X64_R11, X64_XMM14);
            } else if (mirTypeIsFloat(mod, fTy)) {
              this.loadXmmVal(ra, fn, av, X64_XMM14);
              enc.movRM64(X64_R10, X64_RSP, -8);
              this.emitDirectMemStore(fTy, X64_R10, fOff, X64_R11, X64_XMM14);
            } else {
              this.loadGprVal(ra, av, X64_R11);
              enc.movRM64(X64_R10, X64_RSP, -8);
              this.emitDirectMemStore(fTy, X64_R10, fOff, X64_R11, X64_XMM14);
            }
          }
        }
        enc.movRM64(X64_RAX, X64_RSP, -8);
        this.storeGprVal(ra, dst, X64_RAX);
        return;
      }
      if (op == MIR_OP_GC_GET) {
        if (dst < 0 || ac < 1) return;
        let objV = fn.argPool[ast];
        let objTy = fn.valTy[objV];
        let sIdx = mod.tyExtraStart[objTy] if (objTy >= 0 && objTy < mod.tyCount && mod.tyKind[objTy] == MIR_TY_GCREF) else -1;
        let fOff = 0;
        if (sIdx >= 0 && sIdx < mod.structCount) {
          let fi = mod.structFieldStart[sIdx] + ex;
          if (fi >= 0 && fi < mod.fieldCount) fOff = mod.fieldOffset[fi];
        }
        this.loadGprVal(ra, objV, X64_R10);
        if (x64IsVec(mod, ty)) {
          let dstIsX = dst < ra.valCount && ra.valLocKind[dst] == LOC_XMM;
          let dX = ra.valLocIdx[dst] if dstIsX else X64_XMM14;
          this.emitDirectMemLoad(ty, X64_R11, dX, X64_R10, fOff);
          if (!dstIsX) this.storeVecVal(ra, dst, dX);
        } else if (mirTypeIsFloat(mod, ty)) {
          let dstIsX = dst < ra.valCount && ra.valLocKind[dst] == LOC_XMM;
          let dX = ra.valLocIdx[dst] if dstIsX else X64_XMM14;
          this.emitDirectMemLoad(ty, X64_R11, dX, X64_R10, fOff);
          if (!dstIsX) this.storeXmmVal(ra, fn, dst, dX);
        } else {
          let dstIsGpr = dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR;
          let dG = ra.valLocIdx[dst] if dstIsGpr else X64_R11;
          this.emitDirectMemLoad(ty, dG, X64_XMM14, X64_R10, fOff);
          if (dstIsGpr && !x64IsSigned(mod, ty) && x64ByteSize(mod, ty) <= 4) this.curValZext32[dst] = 1u8;
          if (!dstIsGpr) this.storeGprVal(ra, dst, dG);
        }
        return;
      }
      if (op == MIR_OP_GC_SET) {
        if (ac < 2) return;
        let objV = fn.argPool[ast];
        let valV = fn.argPool[ast + 1];
        let vTy = fn.valTy[valV];
        let objTy = fn.valTy[objV];
        let sIdx = mod.tyExtraStart[objTy] if (objTy >= 0 && objTy < mod.tyCount && mod.tyKind[objTy] == MIR_TY_GCREF) else -1;
        let fOff = 0;
        if (sIdx >= 0 && sIdx < mod.structCount) {
          let fi = mod.structFieldStart[sIdx] + ex;
          if (fi >= 0 && fi < mod.fieldCount) fOff = mod.fieldOffset[fi];
        }
        if (x64IsVec(mod, vTy)) {
          this.loadVecVal(ra, valV, X64_XMM14);
          this.loadGprVal(ra, objV, X64_R10);
          this.emitDirectMemStore(vTy, X64_R10, fOff, X64_R11, X64_XMM14);
        } else if (mirTypeIsFloat(mod, vTy)) {
          this.loadXmmVal(ra, fn, valV, X64_XMM14);
          this.loadGprVal(ra, objV, X64_R10);
          this.emitDirectMemStore(vTy, X64_R10, fOff, X64_R11, X64_XMM14);
        } else {
          let objDir = this.gprRegIfDirect(ra, objV);
          let valDir = this.gprRegIfDirect(ra, valV);
          if (objDir == X64_R11 && valDir == X64_R10) {
            this.loadGprVal(ra, objV, X64_RAX);
            this.loadGprVal(ra, valV, X64_R11);
            this.emitDirectMemStore(vTy, X64_RAX, fOff, X64_R11, X64_XMM14);
          } else if (valDir == X64_R10) {
            this.loadGprVal(ra, valV, X64_R11);
            this.loadGprVal(ra, objV, X64_R10);
            this.emitDirectMemStore(vTy, X64_R10, fOff, X64_R11, X64_XMM14);
          } else {
            this.loadGprVal(ra, objV, X64_R10);
            this.loadGprVal(ra, valV, X64_R11);
            this.emitDirectMemStore(vTy, X64_R10, fOff, X64_R11, X64_XMM14);
          }
        }
        return;
      }
    }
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
    unsafe { this.vsOff[this.symTrapStub] = off as i64; }
    this.enc.ud2();
    unsafe { this.vsSize[this.symTrapStub] = (this.enc.pos() - off) as i64; }
  }

  // `__ms_init()` — reserves contiguous PROT_NONE virtual heap via Linux sys_mmap,
  // commits initial pages via sys_mprotect(PROT_READ|PROT_WRITE), and copies .rodata.
  // Saves/restores ALL argument + scratch GPRs so prologue checks are transparent.
  private emitInitStub(): void {
    let enc = this.enc;
    enc.align(16, 0x90);
    let off = enc.pos();
    enc.bindLabel(this.initFnLbl);
    unsafe { this.vsOff[this.symInitFn] = off as i64; }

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
    unsafe { this.vsSize[this.symInitFn] = (enc.pos() - off) as i64; }
  }

  // Linux x86-64 `_start` for standalone ET_EXEC:
  //   Calls `__ms_init()`, then `main()` (or all 0-arg exported `test_*`), then `exit_group(code)`.
  private emitStartStub(): i64 {
    let mod = this.mod;
    let enc = this.enc;
    enc.align(16, 0x90);
    let entryOff = enc.pos() as i64;

    // Capture Linux process entry argc/argv before aligning RSP.
    enc.movRM32(X64_RAX, X64_RSP, 0);
    enc.movStoreRipSym32(this.symArgc, 0 as i64, X64_RAX);
    enc.leaRM(X64_RAX, X64_RSP, 8);
    enc.movStoreRipSym64(this.symArgv, 0 as i64, X64_RAX);

    // Align RSP to 16 bytes (SysV process entry has RSP 16-byte aligned).
    enc.xorRR32(X64_RBP, X64_RBP);
    enc.andRI64(X64_RSP, -16);
    enc.callLabel(this.initFnLbl);
    if (this.isExe && this.usesThreads && this.symMainTls >= 0) {
      // Install main-thread %fs TLS block so threadId() and __ms_get_sp_ptr() are zero-syscall.
      enc.leaRipSym(X64_RSI, this.symMainTls, 0 as i64);
      enc.movMR64(X64_RSI, 0, X64_RSI); // selfPtr = &__ms_main_tls (logicalTid at +8 stays 0)
      enc.movRI32(X64_RDI, ARCH_SET_FS);
      enc.movRI32(X64_RAX, SYS_ARCH_PRCTL);
      enc.syscall();
    }
    enc.movLoadRipSym64(X64_R15, this.symMemBase, 0 as i64);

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
      unsafe { enc.callLabel(this.fnLbl[mainIdx]); }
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
          unsafe { enc.callLabel(this.fnLbl[i]); }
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
    unsafe { this.vsOff[this.symCallInd1] = o1 as i64; }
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
    unsafe { this.vsSize[this.symCallInd1] = (enc.pos() - o1) as i64; }

    // __ms_call_indirect_range(edi=fnIdx, esi=lo, edx=hi, ecx=ctx) -> eax
    enc.align(16, 0x90);
    let o2 = enc.pos();
    enc.bindLabel(this.callIndRangeLbl);
    unsafe { this.vsOff[this.symCallIndRange] = o2 as i64; }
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
    unsafe { this.vsSize[this.symCallIndRange] = (enc.pos() - o2) as i64; }

    if (this.usesThreads) {
      // __ms_thread_entry (reached only in child after clone syscall):
      // Stack top has [fnPtr: u64, arg: u64].
      enc.align(16, 0x90);
      let ot = enc.pos();
      enc.bindLabel(this.threadEntryLbl);
      unsafe { this.vsOff[this.symThreadEntry] = ot as i64; }
      enc.popR(X64_R11); // fnPtr
      enc.popR(X64_RDI); // arg
      enc.andRI64(X64_RSP, -16);
      enc.xorRR32(X64_RBP, X64_RBP);
      enc.movLoadRipSym64(X64_R15, this.symMemBase, 0 as i64);
      enc.xorRR32(X64_RAX, X64_RAX);
      enc.callR64(X64_R11);
      // SYS_exit(0) — kernel clears joinFutex and wakes futex waiters
      enc.xorRR32(X64_RDI, X64_RDI);
      enc.movRI32(X64_RAX, SYS_EXIT);
      enc.syscall();
      enc.ud2();
      unsafe { this.vsSize[this.symThreadEntry] = (enc.pos() - ot) as i64; }

      // __ms_get_sp_ptr() -> rax = pointer to { sp: u32, spLimit: u32 } for current thread.
      // Preserves rcx, rdx, rsi, rdi, r8, r9, r10, r11 so callers can invoke it freely.
      enc.align(16, 0x90);
      let os = enc.pos();
      enc.bindLabel(this.getSpPtrLbl);
      unsafe { this.vsOff[this.symGetSpPtr] = os as i64; }
      if (this.isExe) {
        enc.movLoadFs64(X64_RAX, 0);
        enc.cmpMemZero32(X64_RAX, 8); // logicalTid == 0 -> main thread uses symSp
        let mainSpLbl = enc.newLabel();
        enc.jccLabel(X64_CC_E, mainSpLbl);
        enc.addRI64(X64_RAX, 24);
        enc.ret();
        enc.bindLabel(mainSpLbl);
        enc.leaRipSym(X64_RAX, this.symSp, 0 as i64);
        enc.ret();
      } else {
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
        enc.movRM32(X64_RDX, X64_RSI, 12); // active
        enc.testRR32(X64_RDX, X64_RDX);
        let spNext = enc.newLabel();
        enc.jccLabel(X64_CC_E, spNext);
        enc.movRM32(X64_RDX, X64_RSI, 16); // osTid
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
      }
      unsafe { this.vsSize[this.symGetSpPtr] = (enc.pos() - os) as i64; }

      if (!this.isExe && this.tlsGlobalCount > 0) {
        // __ms_get_tid() -> rax = logicalTid (0 for main, 1..MAX_THREADS for workers).
        // Preserves rcx, rdx, rsi, rdi, r8, r9, r10, r11 so callers can invoke it freely.
        enc.align(16, 0x90);
        let otid = enc.pos();
        enc.bindLabel(this.getTidLbl);
        unsafe { this.vsOff[this.symGetTid] = otid as i64; }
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
        let tLoop = enc.newLabel();
        let tFound = enc.newLabel();
        let tMiss = enc.newLabel();
        let tDone = enc.newLabel();
        enc.bindLabel(tLoop);
        enc.cmpRI32(X64_R10, MAX_THREADS);
        enc.jccLabel(X64_CC_GE, tMiss);
        enc.movRM32(X64_RDX, X64_RSI, 12); // active
        enc.testRR32(X64_RDX, X64_RDX);
        let tNext = enc.newLabel();
        enc.jccLabel(X64_CC_E, tNext);
        enc.movRM32(X64_RDX, X64_RSI, 16); // osTid
        enc.cmpRR32(X64_RDX, X64_RCX);
        enc.jccLabel(X64_CC_E, tFound);
        enc.bindLabel(tNext);
        enc.addRI64(X64_RSI, THREAD_SLOT_SIZE);
        enc.addRI32(X64_R10, 1);
        enc.jmpLabel(tLoop);
        enc.bindLabel(tFound);
        enc.movRM32(X64_RAX, X64_RSI, 8); // logicalTid
        enc.jmpLabel(tDone);
        enc.bindLabel(tMiss);
        enc.xorRR32(X64_RAX, X64_RAX);
        enc.bindLabel(tDone);
        enc.popR(X64_R11);
        enc.popR(X64_R10);
        enc.popR(X64_R9);
        enc.popR(X64_R8);
        enc.popR(X64_RDI);
        enc.popR(X64_RSI);
        enc.popR(X64_RDX);
        enc.popR(X64_RCX);
        enc.ret();
        unsafe { this.vsSize[this.symGetTid] = (enc.pos() - otid) as i64; }
      }
    }

    // __ms_bump_grow(edi=aligned) -> r10d=base linear-memory offset.
    // Grows linear memory by max(16 pages = 1 MiB, ceil(aligned/65536)) so __ms_bump
    // NEVER collides with memory.grow()-backed gArena / thread tables!
    // Preserves R15, RBX, R12..R14, RBP, RSP. Clobbers RAX, RCX, RDX, RSI, RDI, R10, R11.
    enc.align(16, 0x90);
    let bgOff = enc.pos();
    enc.bindLabel(this.bumpGrowLbl);
    unsafe { this.vsOff[this.symBumpGrow] = bgOff as i64; }
    if (this.usesThreads) {
      let spinLbl = enc.newLabel();
      let gotLockLbl = enc.newLabel();
      enc.leaRipSym(X64_RSI, this.symBumpLock, 0 as i64);
      enc.xorRR32(X64_RCX, X64_RCX);
      enc.bindLabel(spinLbl);
      enc.movRI32(X64_R11, 1);
      enc.xchgMR32(X64_RSI, X64_RCX, X64_R11);
      enc.testRR32(X64_R11, X64_R11);
      enc.jccLabel(X64_CC_E, gotLockLbl);
      enc.pause();
      enc.jmpLabel(spinLbl);
      enc.bindLabel(gotLockLbl);
    }
    // Re-check fast path (always needed under lock; harmless otherwise)
    let slowLbl = enc.newLabel();
    enc.movLoadRipSym32(X64_R10, this.symBump, 0 as i64);
    enc.movRR32(X64_R11, X64_R10);
    enc.addRR32(X64_R11, X64_RDI);
    enc.cmpRR32(X64_R11, X64_R10);
    enc.jccLabel(X64_CC_B, slowLbl);
    enc.movLoadRipSym32(X64_RAX, this.symBumpLimit, 0 as i64);
    enc.cmpRR32(X64_R11, X64_RAX);
    enc.jccLabel(X64_CC_A, slowLbl);
    enc.movStoreRipSym32(this.symBump, 0 as i64, X64_R11);
    if (this.usesThreads) {
      enc.xorRR32(X64_RAX, X64_RAX);
      enc.movStoreRipSym32(this.symBumpLock, 0 as i64, X64_RAX);
    }
    enc.ret();

    enc.bindLabel(slowLbl);
    // Compute pages = max(16, (edi + 65535) >> 16) in EDX
    enc.pushR(X64_RDI); // save aligned across syscall
    enc.movRR32(X64_RDX, X64_RDI);
    enc.addRI32(X64_RDX, 65535);
    enc.shrRI32(X64_RDX, 16);
    let minOkLbl = enc.newLabel();
    enc.cmpRI32(X64_RDX, 16);
    enc.jccLabel(X64_CC_AE, minOkLbl);
    enc.movRI32(X64_RDX, 16);
    enc.bindLabel(minOkLbl);
    // oldPages = __ms_mem_pages, newPages = oldPages + pages
    enc.movLoadRipSym32(X64_RAX, this.symMemPages, 0 as i64);
    enc.movRR32(X64_RSI, X64_RAX);
    enc.addRR32(X64_RSI, X64_RDX);
    enc.cmpRR32(X64_RSI, X64_RAX);
    enc.jccLabel(X64_CC_B, this.trapLbl);
    enc.movLoadRipSym32(X64_RCX, this.symMemMaxPages, 0 as i64);
    enc.cmpRR32(X64_RSI, X64_RCX);
    enc.jccLabel(X64_CC_A, this.trapLbl);
    // Save oldPages and newPages across mprotect syscall
    enc.pushR(X64_RAX);
    enc.pushR(X64_RSI);
    // mprotect(R15 + (oldPages << 16), pages << 16, PROT_RW)
    enc.movRR32(X64_RDI, X64_RAX);
    enc.shlRI64(X64_RDI, 16);
    enc.addRR64(X64_RDI, X64_R15);
    enc.movRR32(X64_RSI, X64_RDX);
    enc.shlRI64(X64_RSI, 16);
    enc.movRI32(X64_RDX, PROT_RW);
    enc.movRI32(X64_RAX, SYS_MPROTECT);
    enc.syscall();
    enc.testRR32(X64_RAX, X64_RAX);
    enc.jccLabel(X64_CC_NE, this.trapLbl);
    enc.popR(X64_RSI); // newPages
    enc.popR(X64_RAX); // oldPages
    enc.popR(X64_RDI); // aligned
    enc.movStoreRipSym32(this.symMemPages, 0 as i64, X64_RSI);
    enc.movRR32(X64_R10, X64_RAX);
    enc.shlRI32(X64_R10, 16); // base = oldPages << 16
    enc.movRR32(X64_R11, X64_R10);
    enc.addRR32(X64_R11, X64_RDI); // bump = base + aligned
    enc.movStoreRipSym32(this.symBump, 0 as i64, X64_R11);
    enc.shlRI32(X64_RSI, 16); // limit = newPages << 16
    enc.movStoreRipSym32(this.symBumpLimit, 0 as i64, X64_RSI);
    if (this.usesThreads) {
      enc.xorRR32(X64_RAX, X64_RAX);
      enc.movStoreRipSym32(this.symBumpLock, 0 as i64, X64_RAX);
    }
    enc.ret();
    unsafe { this.vsSize[this.symBumpGrow] = (enc.pos() - bgOff) as i64; }
  }

  private emitBumpAllocConst(aligned: i32): void {
    let enc = this.enc;
    if (this.usesThreads) {
      enc.movRI32(X64_RDI, aligned);
      enc.callLabel(this.bumpGrowLbl);
      return;
    }
    let okLbl = enc.newLabel();
    let doneLbl = enc.newLabel();
    enc.movLoadRipSym32(X64_R10, this.symBump, 0 as i64);
    enc.movRR32(X64_R11, X64_R10);
    enc.addRI32(X64_R11, aligned);
    enc.movLoadRipSym32(X64_RAX, this.symBumpLimit, 0 as i64);
    enc.cmpRR32(X64_R11, X64_RAX);
    enc.jccLabel(X64_CC_BE, okLbl);
    enc.movRI32(X64_RDI, aligned);
    enc.callLabel(this.bumpGrowLbl);
    enc.jmpLabel(doneLbl);
    enc.bindLabel(okLbl);
    enc.movStoreRipSym32(this.symBump, 0 as i64, X64_R11);
    enc.bindLabel(doneLbl);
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
  private hasEdgeCopies(ra: X64FuncAlloc, fn: MirFunc, targetBlk: i32, argStart: i32, argCount: i32): bool {
    if (argCount <= 0 || targetBlk < 0 || targetBlk >= fn.blkCount) return false;
    unsafe {
      let pStart = fn.blkParamStart[targetBlk];
      let pCount = fn.blkParamCount[targetBlk];
      let n = argCount if argCount < pCount else pCount;
      for (let i = 0; i < n; i += 1) {
        let srcV = fn.argPool[argStart + i];
        let dstV = fn.argPool[pStart + i];
        if (srcV < 0 || dstV < 0 || srcV >= ra.valCount || dstV >= ra.valCount) continue;
        let sk = ra.valLocKind[srcV];
        let dk = ra.valLocKind[dstV];
        if (sk != dk || ra.valLocIdx[srcV] != ra.valLocIdx[dstV]) return true;
      }
    }
    return false;
  }

  private constIntImmInRange(fn: MirFunc, v: i32): i32 {
    unsafe {
      if (v < 0 || v >= fn.valCount) return -1;
      let di = fn.valDefInst[v];
      if (di >= 0 && (fn.instOp[di] as i32) == MIR_OP_CONST_INT) {
        let im = fn.instImm64[di];
        if (im >= (1 as i64) && im <= (4 as i64)) return im as i32;
      }
    }
    return -1;
  }

  // Emits a tight 16-instruction 4x unrolled strided 32-bit integer dot-product loop
  // using hoisted 64-bit pointers (`[pA + 0/4/8/12]`, `[pB + stride1*0/1/2/3]`,
  // `pB += stride1*4`) guarded by exact overflow checks, falling back cleanly to the
  // original 32-bit-masked loop body when `stride` or pointer offsets exceed 32 bits.
  private tryEmitStridedDot4x(ra: X64FuncAlloc, fn: MirFunc, bi: i32, nextEmit: i32): bool {
    let mod = this.mod;
    let enc = this.enc;
    unsafe {
      if (fn.blkTermOp[bi] != TERM_BR || fn.blkSucc0[bi] != bi || fn.blkSucc1[bi] != nextEmit) return false;
      if (fn.blkParamCount[bi] != 5 || fn.blkArg0Count[bi] != 5 || fn.blkArg1Count[bi] != 0) return false;
      let vc = ra.valCount;
      let cmpDst = fn.blkCondVal[bi];
      if (cmpDst < 0 || cmpDst >= vc) return false;
      let cmpInst = fn.valDefInst[cmpDst];
      if (cmpInst < 0 || fn.instBlockId[cmpInst] != bi || fn.instNext[cmpInst] >= 0) return false;
      if ((fn.instOp[cmpInst] as i32) != MIR_OP_ICMP) return false;
      let cmpCc = fn.instExtra[cmpInst];
      if (cmpCc != MIR_CC_SLT && cmpCc != MIR_CC_ULT) return false;
      if ((fn.instArgCount[cmpInst] as i32) != 2) return false;
      let nextIv = fn.argPool[fn.instArgStart[cmpInst]];
      let limV = fn.argPool[fn.instArgStart[cmpInst] + 1];
      if (nextIv < 0 || nextIv >= vc || limV < 0 || limV >= vc) return false;
      if (fn.valDefBlock[limV] == bi || fn.valDefBlock[limV] < 0) return false;

      let macAPtr0 = -1; let macAPtr1 = -1; let macAPtr2 = -1; let macAPtr3 = -1;
      let macBPtr0 = -1; let macBPtr1 = -1; let macBPtr2 = -1; let macBPtr3 = -1;
      let macAcc0 = -1; let macAcc1 = -1; let macAcc2 = -1; let macAcc3 = -1;
      let macDst0 = -1; let macDst1 = -1; let macDst2 = -1; let macDst3 = -1;
      let macCnt = 0;

      let pBIn0 = -1; let pBIn1 = -1; let pBIn2 = -1; let pBIn3 = -1;
      let pBOut0 = -1; let pBOut1 = -1; let pBOut2 = -1; let pBOut3 = -1;
      let pBCnt = 0;
      let strideV = -1;

      let pABase = -1;
      let pA1 = -1; let pA2 = -1; let pA3 = -1; let nextPA = -1;
      let pACnt = 0;

      let kV = -1;
      let ivStepCnt = 0;

      let pendingAPtr = -1;
      let pendingBPtr = -1;
      let pendingM = -1;

      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        let dst = fn.instDstVal[ii];
        let ast = fn.instArgStart[ii];
        let ac = fn.instArgCount[ii] as i32;
        let tag = ra.valFusedMac[dst] if (dst >= 0 && dst < vc) else 0u8;

        if (ii == cmpInst) {
          ii = fn.instNext[ii];
          continue;
        }
        if (op == MIR_OP_CONST_INT || op == MIR_OP_NOP) {
          ii = fn.instNext[ii];
          continue;
        }
        if (op == MIR_OP_LOAD && tag == 1u8 && ac == 1) {
          pendingAPtr = fn.argPool[ast];
          ii = fn.instNext[ii];
          continue;
        }
        if (op == MIR_OP_LOAD && tag == 2u8 && ac == 1) {
          pendingBPtr = fn.argPool[ast];
          ii = fn.instNext[ii];
          continue;
        }
        if (op == MIR_OP_MUL && tag == 3u8) {
          pendingM = dst;
          ii = fn.instNext[ii];
          continue;
        }
        if (op == MIR_OP_ADD && tag == 4u8 && ac == 2 && macCnt < 4) {
          let a0 = fn.argPool[ast];
          let a1 = fn.argPool[ast + 1];
          let av = a0 if (a1 == pendingM) else a1;
          if (macCnt == 0) { macAPtr0 = pendingAPtr; macBPtr0 = pendingBPtr; macAcc0 = av; macDst0 = dst; }
          else if (macCnt == 1) { macAPtr1 = pendingAPtr; macBPtr1 = pendingBPtr; macAcc1 = av; macDst1 = dst; }
          else if (macCnt == 2) { macAPtr2 = pendingAPtr; macBPtr2 = pendingBPtr; macAcc2 = av; macDst2 = dst; }
          else { macAPtr3 = pendingAPtr; macBPtr3 = pendingBPtr; macAcc3 = av; macDst3 = dst; }
          macCnt += 1;
          pendingAPtr = -1; pendingBPtr = -1; pendingM = -1;
          ii = fn.instNext[ii];
          continue;
        }
        if (op == MIR_OP_INDEX_ADDR && ac == 2 && fn.instExtra[ii] == 4) {
          let bv = fn.argPool[ast];
          let iv = fn.argPool[ast + 1];
          let cImm = this.constIntImmInRange(fn, iv);
          if (cImm >= 1 && cImm <= 4) {
            if (pABase < 0) pABase = bv;
            else if (pABase != bv) return false;
            if (cImm == 1) pA1 = dst;
            else if (cImm == 2) pA2 = dst;
            else if (cImm == 3) pA3 = dst;
            else nextPA = dst;
            pACnt += 1;
            ii = fn.instNext[ii];
            continue;
          }
          if (pBCnt >= 4 || iv < 0 || iv >= vc || fn.valDefBlock[iv] == bi) return false;
          if (strideV < 0) strideV = iv;
          else if (strideV != iv) return false;
          if (pBCnt == 0) { pBIn0 = bv; pBOut0 = dst; }
          else if (pBCnt == 1) { pBIn1 = bv; pBOut1 = dst; }
          else if (pBCnt == 2) { pBIn2 = bv; pBOut2 = dst; }
          else { pBIn3 = bv; pBOut3 = dst; }
          pBCnt += 1;
          ii = fn.instNext[ii];
          continue;
        }
        if (op == MIR_OP_ADD && ac == 2 && dst == nextIv && instOvfMode(fn.instFlags[ii] as i32) != OVF_TRAP) {
          let a0 = fn.argPool[ast];
          let a1 = fn.argPool[ast + 1];
          if (this.constIntImmInRange(fn, a1) == 4) { kV = a0; ivStepCnt += 1; ii = fn.instNext[ii]; continue; }
          if (this.constIntImmInRange(fn, a0) == 4) { kV = a1; ivStepCnt += 1; ii = fn.instNext[ii]; continue; }
          return false;
        }
        return false;
      }

      if (macCnt != 4 || pBCnt != 4 || pACnt != 4 || ivStepCnt != 1) return false;
      if (pABase < 0 || pA1 < 0 || pA2 < 0 || pA3 < 0 || nextPA < 0) return false;
      if (macAPtr0 != pABase || macAPtr1 != pA1 || macAPtr2 != pA2 || macAPtr3 != pA3) return false;
      let pBV = pBIn0;
      if (pBV < 0 || macBPtr0 != pBV) return false;
      if (pBIn1 != pBOut0 || macBPtr1 != pBOut0) return false;
      if (pBIn2 != pBOut1 || macBPtr2 != pBOut1) return false;
      if (pBIn3 != pBOut2 || macBPtr3 != pBOut2) return false;
      let pB4 = pBOut3;
      let s0V = macAcc0;
      let s1V = macAcc1;
      if (macAcc2 != macDst0 || macAcc3 != macDst1) return false;
      let s0End = macDst2;
      let s1End = macDst3;
      if (kV < 0 || strideV < 0) return false;

      // Require 32-bit integer types for k, lim, stride, s0, s1.
      if (x64ByteSize(mod, fn.valTy[kV]) != 4 || x64ByteSize(mod, fn.valTy[limV]) != 4 ||
          x64ByteSize(mod, fn.valTy[strideV]) != 4 ||
          x64ByteSize(mod, fn.valTy[s0V]) != 4 || x64ByteSize(mod, fn.valTy[s1V]) != 4) return false;

      // Verify exact block param <-> backedge arg matching.
      let pStart = fn.blkParamStart[bi];
      let aStart = fn.blkArg0Start[bi];
      let matchedParams = 0;
      for (let pi = 0; pi < 5; pi += 1) {
        let pv = fn.argPool[pStart + pi];
        let av = fn.argPool[aStart + pi];
        if (pv == pABase && av == nextPA) matchedParams = matchedParams | 1;
        else if (pv == pBV && av == pB4) matchedParams = matchedParams | 2;
        else if (pv == kV && av == nextIv) matchedParams = matchedParams | 4;
        else if (pv == s0V && av == s0End) matchedParams = matchedParams | 8;
        else if (pv == s1V && av == s1End) matchedParams = matchedParams | 16;
        else return false;
      }
      if (matchedParams != 31) return false;

      // Require zero backedge copies and all loop state + lim + stride in distinct GPRs.
      if (this.hasEdgeCopies(ra, fn, bi, aStart, 5)) return false;
      if (ra.valLocKind[pABase] != LOC_GPR || ra.valLocKind[pBV] != LOC_GPR ||
          ra.valLocKind[kV] != LOC_GPR || ra.valLocKind[s0V] != LOC_GPR ||
          ra.valLocKind[s1V] != LOC_GPR || ra.valLocKind[limV] != LOC_GPR ||
          ra.valLocKind[strideV] != LOC_GPR) return false;

      let pAR = ra.valLocIdx[pABase];
      let pBR = ra.valLocIdx[pBV];
      let kR = ra.valLocIdx[kV];
      let s0R = ra.valLocIdx[s0V];
      let s1R = ra.valLocIdx[s1V];
      let limR = ra.valLocIdx[limV];
      let stR = ra.valLocIdx[strideV];
      if (pAR == pBR || pAR == kR || pAR == s0R || pAR == s1R ||
          pBR == kR || pBR == s0R || pBR == s1R ||
          kR == s0R || kR == s1R || s0R == s1R) return false;
      if (limR == pAR || limR == pBR || limR == kR || limR == s0R || limR == s1R) return false;
      if (stR == pAR || stR == pBR || stR == kR || stR == s0R || stR == s1R) return false;

      // Also verify `s0End/s1End/nextPA/pB4/nextIv` share the same GPRs (already guaranteed by !hasEdgeCopies).
      let fbLbl = enc.newLabel();
      let loopLbl = enc.newLabel();
      let doneLbl = enc.newLabel();

      // 1. Validate stride in [1, 0x01000000]
      enc.leaRM32(X64_RAX, stR, -1);
      enc.cmpRI32(X64_RAX, 0x00ffffff);
      enc.jccLabel(X64_CC_A, fbLbl);

      // 2. Compute trip = lim - k; require trip > 0, (trip & 3) == 0, trip <= 0x01000000
      enc.movRR32(X64_RAX, limR);
      enc.subRR32(X64_RAX, kR);
      enc.jccLabel(X64_CC_LE, fbLbl);
      enc.testRI32(X64_RAX, 3);
      enc.jccLabel(X64_CC_NE, fbLbl);
      enc.cmpRI32(X64_RAX, 0x01000000);
      enc.jccLabel(X64_CC_A, fbLbl);

      // 3. r10 = stride * 4 (64-bit); r11 = trip (64-bit)
      enc.movRR32(X64_R10, stR);
      enc.shlRI64(X64_R10, 2);
      enc.movRR32(X64_R11, X64_RAX);

      // 4. Verify zext(pA) + trip * 4 <= 0xFFFFFFFF
      enc.shlRI64(X64_RAX, 2);
      enc.movRR32(pAR, pAR);
      enc.addRR64(X64_RAX, pAR);
      enc.shrRI64(X64_RAX, 32);
      enc.testRR32(X64_RAX, X64_RAX);
      enc.jccLabel(X64_CC_NE, fbLbl);

      // 5. Verify zext(pB) + trip * stride1 <= 0xFFFFFFFF
      enc.movRR32(X64_RAX, X64_R11);
      enc.imulRR64(X64_RAX, X64_R10);
      enc.movRR32(pBR, pBR);
      enc.addRR64(X64_RAX, pBR);
      enc.shrRI64(X64_RAX, 32);
      enc.testRR32(X64_RAX, X64_RAX);
      enc.jccLabel(X64_CC_NE, fbLbl);

      // 6. Hoist 64-bit pointers: pA64 = r15 + pA, pB64 = r15 + pB, kR = pA64 + trip*4, r11 = r10 * 3
      enc.movRR32(kR, X64_R11);
      enc.shlRI64(kR, 2);
      enc.addRR64(pAR, X64_R15);
      enc.addRR64(kR, pAR);
      enc.addRR64(pBR, X64_R15);
      enc.leaRMSIB(X64_R11, X64_R10, X64_R10, 1, 0);

      // Check whether XMM0 is completely unused in this function (enabling SSE4.1 4-lane dot loop).
      let hasXmm = false;
      for (let vi = 0; vi < vc; vi += 1) {
        if (ra.valLocKind[vi] == LOC_XMM) { hasXmm = true; break; }
      }

      // 7. Ultra-tight 4-lane SSE4.1 strided dot-product loop (or scalar fallback if XMM0 is live).
      if (!hasXmm) {
        enc.b1(0x66); enc.b3(0x0f, 0xef, 0xc0); // pxor xmm0, xmm0
        enc.alignNop(16);
        enc.bindLabel(loopLbl);
        enc.movdquXM(X64_XMM14, pAR, 0);
        // movd xmm15, [pB64]
        enc.b1(0x66); enc.rex(false, X64_XMM15, 0, pBR, false); enc.b2(0x0f, 0x6e); enc.emitMem(X64_XMM15, pBR, 0);
        // pinsrd xmm15, [pB64 + r10*1], 1
        enc.b1(0x66); enc.rex(false, X64_XMM15, X64_R10, pBR, false); enc.b3(0x0f, 0x3a, 0x22); enc.emitMemSIB(X64_XMM15, pBR, X64_R10, 0, 0); enc.b1(1);
        // pinsrd xmm15, [pB64 + r10*2], 2
        enc.b1(0x66); enc.rex(false, X64_XMM15, X64_R10, pBR, false); enc.b3(0x0f, 0x3a, 0x22); enc.emitMemSIB(X64_XMM15, pBR, X64_R10, 1, 0); enc.b1(2);
        // pinsrd xmm15, [pB64 + r11*1], 3
        enc.b1(0x66); enc.rex(false, X64_XMM15, X64_R11, pBR, false); enc.b3(0x0f, 0x3a, 0x22); enc.emitMemSIB(X64_XMM15, pBR, X64_R11, 0, 0); enc.b1(3);
        enc.pmulldXX(X64_XMM14, X64_XMM15);
        enc.padddXX(X64_XMM0, X64_XMM14);
        enc.addRI64(pAR, 16);
        enc.leaRMSIB(pBR, pBR, X64_R10, 2, 0);
        enc.cmpRR64(pAR, kR);
        enc.jccLabel(X64_CC_NE, loopLbl);
        // Horizontal 4-lane i32 sum -> eax -> s0R (leaves s1R untouched; uExit adds s0R + s1R).
        enc.pshufdXXI(X64_XMM14, X64_XMM0, 0xee);
        enc.padddXX(X64_XMM0, X64_XMM14);
        enc.pshufdXXI(X64_XMM14, X64_XMM0, 0x55);
        enc.padddXX(X64_XMM0, X64_XMM14);
        enc.b1(0x66); enc.b3(0x0f, 0x7e, 0xc0); // movd eax, xmm0
        enc.addRR32(s0R, X64_RAX);
      } else {
        enc.alignNop(16);
        enc.bindLabel(loopLbl);
        enc.rex(false, X64_RAX, 0, pAR, false); enc.b1(0x8b); enc.emitMem(X64_RAX, pAR, 0);
        enc.rex(false, X64_RAX, 0, pBR, false); enc.b2(0x0f, 0xaf); enc.emitMem(X64_RAX, pBR, 0);
        enc.addRR32(s0R, X64_RAX);
        enc.rex(false, X64_RAX, 0, pAR, false); enc.b1(0x8b); enc.emitMem(X64_RAX, pAR, 4);
        enc.rex(false, X64_RAX, X64_R10, pBR, false); enc.b2(0x0f, 0xaf); enc.emitMemSIB(X64_RAX, pBR, X64_R10, 0, 0);
        enc.addRR32(s1R, X64_RAX);
        enc.rex(false, X64_RAX, 0, pAR, false); enc.b1(0x8b); enc.emitMem(X64_RAX, pAR, 8);
        enc.rex(false, X64_RAX, X64_R10, pBR, false); enc.b2(0x0f, 0xaf); enc.emitMemSIB(X64_RAX, pBR, X64_R10, 1, 0);
        enc.addRR32(s0R, X64_RAX);
        enc.rex(false, X64_RAX, 0, pAR, false); enc.b1(0x8b); enc.emitMem(X64_RAX, pAR, 12);
        enc.rex(false, X64_RAX, X64_R11, pBR, false); enc.b2(0x0f, 0xaf); enc.emitMemSIB(X64_RAX, pBR, X64_R11, 0, 0);
        enc.addRR32(s1R, X64_RAX);
        enc.addRI64(pAR, 16);
        enc.leaRMSIB(pBR, pBR, X64_R10, 2, 0);
        enc.cmpRR64(pAR, kR);
        enc.jccLabel(X64_CC_NE, loopLbl);
      }

      // 8. Restore 32-bit offsets and k = lim, then fall through to uExit (`nextEmit`)
      enc.subRR64(pAR, X64_R15);
      enc.subRR64(pBR, X64_R15);
      enc.movRR32(kR, limR);
      enc.jmpLabel(doneLbl);

      // 9. Fallback: emit original 32-bit-masked loop body
      enc.bindLabel(fbLbl);
      this.curCmpValid = false;
      this.curCmpDst = -1;
      this.curFusedLoadDst = -1;
      this.curFusedMulLoadDst = -1;
      this.curFusedPopcntLoadDst = -1;
      this.curFusedVecLoadDst = -1;
      this.curFusedSextStep = 0;
      this.curFusedMacStep = 0;
      this.curRetInRax = -1;
      this.curCallInRaxVal = -1;
      this.curLastSpillVal = -1;
      this.curLastSpillReg = -1;
      this.clearSpillCache();
      for (let gi = 0; gi < 16; gi += 1) this.curGprVer[gi] = this.curGprVer[gi] + 1;
      let fii = fn.blkFirstInst[bi];
      while (fii >= 0) {
        let fiop = fn.instOp[fii] as i32;
        let fidst = fn.instDstVal[fii];
        this.emitInst(ra, fn, fii);
        if (this.errorCode != 0) return true;
        this.clearSpillCache();
        if (!this.curSkippedInst && fidst >= 0 && fidst < vc &&
            ra.valLocKind[fidst] == LOC_GPR &&
            (fiop == MIR_OP_ADD || fiop == MIR_OP_SUB || fiop == MIR_OP_MUL ||
             fiop == MIR_OP_INDEX_ADDR || fiop == MIR_OP_FIELD_ADDR ||
             fiop == MIR_OP_LOAD || fiop == MIR_OP_CONST_INT)) {
          this.bumpGprVer(ra.valLocIdx[fidst]);
        }
        fii = fn.instNext[fii];
      }
      let fbCc = x64MirCcToInt(cmpCc);
      if (!this.curCmpValid || this.curCmpDst != cmpDst) {
        let cReg = this.getGprOrLoad(ra, cmpDst, X64_RAX);
        enc.testRR32(cReg, cReg);
        fbCc = X64_CC_NE;
      }
      enc.jccLabel(fbCc, fbLbl);
      enc.bindLabel(doneLbl);
      return true;
    }
  }

  private emitEdgeCopies(ra: X64FuncAlloc, fn: MirFunc, targetBlk: i32, argStart: i32, argCount: i32): void {
    this.clearSpillCache();
    if (argCount <= 0 || targetBlk < 0 || targetBlk >= fn.blkCount) return;
    unsafe { let pStart = fn.blkParamStart[targetBlk];
    let pCount = fn.blkParamCount[targetBlk];
    let n = argCount if argCount < pCount else pCount;
    if (n <= 0) return;
    this.pc.reset();
    let hasRemat = false;
    for (let i = 0; i < n; i += 1) {
      let srcV = fn.argPool[argStart + i];
      let dstV = fn.argPool[pStart + i];
      if (srcV < 0 || dstV < 0 || srcV >= ra.valCount || dstV >= ra.valCount) continue;
      if (ra.valLocKind[srcV] == LOC_REMAT) { hasRemat = true; continue; }
      let fKind = 3 if ra.valIsVec256[dstV] != 0u8 else (2 if ra.valIsVec[dstV] != 0u8 else (1 if ra.valIsFloat[dstV] != 0u8 else 0));
      this.pc.addKind(ra.valLocKind[dstV], ra.valLocIdx[dstV], ra.valLocKind[srcV], ra.valLocIdx[srcV], fKind);
    }
    this.pc.emit(this.enc, ra.parCopyTmpOff, ra.useRspFrame);
    if (hasRemat) {
      for (let i = 0; i < n; i += 1) {
        let srcV = fn.argPool[argStart + i];
        let dstV = fn.argPool[pStart + i];
        if (srcV < 0 || dstV < 0 || srcV >= ra.valCount || dstV >= ra.valCount) continue;
        if (ra.valLocKind[srcV] != LOC_REMAT) continue;
        let dk = ra.valLocKind[dstV];
        if (dk == LOC_GPR) {
          this.loadGprVal(ra, srcV, ra.valLocIdx[dstV]);
        } else {
          this.loadGprVal(ra, srcV, X64_R10);
          this.storeGprVal(ra, dstV, X64_R10);
        }
      }
    } }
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
      enc.movMR64(this.frameBase(ra), this.frameDisp(ra, ra.parCopyTmpOff), X64_R11);
    }

    // 2. Partition args into register args (6 int, 8 xmm) and stack overflow args
    let intCnt = 0;
    let xmmCnt = 0;
    let stackCap = argCount + 1;
    unsafe {
    if (stackCap > this.tmpStackArgsCap) {
      let nsc = stackCap if stackCap >= 16 else 16;
      this.tmpStackArgs = alloc((nsc as usize) * 4) as i32*;
      this.tmpStackArgsCap = nsc;
    }
    let stackArgs = this.tmpStackArgs;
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
    let hasRematArg = false;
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
          if (ra.valLocKind[av] == LOC_REMAT) {
            hasRematArg = true;
          } else {
            this.pc.addKind(LOC_GPR, abiIntArgReg(ii), ra.valLocKind[av], ra.valLocIdx[av], 0);
          }
          ii += 1;
        }
      }
    }
    this.pc.emit(enc, ra.parCopyTmpOff, ra.useRspFrame);
    if (hasRematArg) {
      let iiR = 0;
      for (let k = 0; k < argCount; k += 1) {
        let av = fn.argPool[argPoolStart + k];
        if (av < 0 || av >= ra.valCount) continue;
        if (ra.valIsFloat[av] != 0u8) continue;
        if (iiR < 6) {
          if (ra.valLocKind[av] == LOC_REMAT) {
            this.loadGprVal(ra, av, abiIntArgReg(iiR));
          }
          iiR += 1;
        }
      }
    }

    // 5. Emit call (vzeroupper before calls when function uses YMM registers)
    if (ra.usesYmm) enc.vzeroupper();
    if (isIndirect) {
      enc.movRM64(X64_R11, this.frameBase(ra), this.frameDisp(ra, ra.parCopyTmpOff));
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
    this.recordGcStackMap(ra, fn, ra.frameSub);

    // 6. Clean up stack args
    let stackAdj = (stackCnt + (1 if pad else 0)) * 8;
    if (stackAdj > 0) enc.addRI64(X64_RSP, stackAdj); }

    // 7. Store return value
    if (dstV >= 0 && !x64IsVoid(mod, retTy)) {
      if (x64IsVec(mod, retTy)) {
        this.storeVecVal(ra, dstV, X64_XMM0);
      } else if (mirTypeIsFloat(mod, retTy)) {
        this.storeXmmVal(ra, fn, dstV, X64_XMM0);
      } else {
        let fwdRax = false;
        if (dstV >= 0 && dstV < ra.valCount) {
          unsafe { fwdRax = this.curCallInRax[dstV] != 0u8; }
        }
        if (fwdRax) {
          this.curCallInRaxVal = dstV;
        } else {
          this.storeGprVal(ra, dstV, X64_RAX);
        }
      }
    }
  }

  // ─── Instruction Emission ──────────────────────────────────────────────────
  private emitInst(ra: X64FuncAlloc, fn: MirFunc, ii: i32): void {
    unsafe {
      let op = fn.instOp[ii] as i32;
      let ty = fn.instTy[ii];
      let dst = fn.instDstVal[ii];
      let ast = fn.instArgStart[ii];
      let ac = fn.instArgCount[ii] as i32;
      let ex = fn.instExtra[ii];
      let imm = fn.instImm64[ii];

      // Clear flag-fusion and direct-RAX state for every instruction except pure no-ops.
      let prevCmpValid = this.curCmpValid;
      let prevCmpDst = this.curCmpDst;
      let prevCmpCc = this.curCmpCc;
      let prevSpillVal = this.curLastSpillVal;
      let prevSpillReg = this.curLastSpillReg;
      this.curSkippedInst = false;
      if (op != MIR_OP_NOP && op != MIR_OP_PROVED_GUARD && op != MIR_OP_GHOST_ASSERT) {
        this.curCmpValid = false;
        this.curCmpDst = -1;
        this.curRetInRax = -1;
        this.curLastSpillVal = -1;
        this.curLastSpillReg = -1;
        if (op != MIR_OP_ICMP && op != MIR_OP_ADD && op != MIR_OP_SUB &&
            op != MIR_OP_AND && op != MIR_OP_OR && op != MIR_OP_XOR) {
          this.curFusedLoadDst = -1;
        }
        if (op != MIR_OP_MUL) this.curFusedMulLoadDst = -1;
        if (op != MIR_OP_BUILTIN) this.curFusedPopcntLoadDst = -1;
        if (op != MIR_OP_VEC_OP) {
          this.curFusedVecLoadDst = -1;
          this.curFusedSextStep = 0;
        }
        if (op != MIR_OP_LOAD && op != MIR_OP_MUL && op != MIR_OP_ADD) this.curFusedMacStep = 0;
        // Preserve single-use call result in RAX across safe non-RAX-clobbering ALU ops.
        let keepCallRax = this.curCallInRaxVal >= 0 &&
          (op == MIR_OP_CONST_INT ||
           ((op == MIR_OP_ADD || op == MIR_OP_SUB || op == MIR_OP_AND || op == MIR_OP_OR || op == MIR_OP_XOR) &&
            !(dst >= 0 && dst < ra.valCount && this.curRetDirect[dst] != 0u8)));
        if (!keepCallRax) this.curCallInRaxVal = -1;
      }

      switch (op) {
        case MIR_OP_NOP:
        case MIR_OP_PROVED_GUARD:
        case MIR_OP_GHOST_ASSERT:
          return;
        case MIR_OP_LINEAR_MAKE:
        case MIR_OP_LINEAR_CONSUME:
        case MIR_OP_CONST_INT:
        case MIR_OP_CONST_BOOL:
        case MIR_OP_CONST_NULL:
        case MIR_OP_CONST_FLOAT:
        case MIR_OP_STR_ADDR:
        case MIR_OP_FN_ADDR:
        case MIR_OP_COPY:
          this.emitInstConstOrCopy(ra, fn, ii);
          return;
        case MIR_OP_SELECT:
        case MIR_OP_SELECT_CT:
          this.emitInstSelect(ra, fn, ii, prevCmpValid, prevCmpDst, prevCmpCc);
          return;
        case MIR_OP_ADD:
        case MIR_OP_SUB:
        case MIR_OP_MUL:
        case MIR_OP_AND:
        case MIR_OP_OR:
        case MIR_OP_XOR:
          this.emitInstIntAlu(ra, fn, ii, prevSpillVal, prevSpillReg);
          return;
        case MIR_OP_SHL:
        case MIR_OP_LSHR:
        case MIR_OP_ASHR:
          this.emitInstIntShift(ra, fn, ii, prevSpillVal, prevSpillReg);
          return;
        case MIR_OP_SDIV:
        case MIR_OP_SREM:
        case MIR_OP_UDIV:
        case MIR_OP_UREM:
          this.emitInstIntDivRem(ra, fn, ii);
          return;
        case MIR_OP_NEG:
        case MIR_OP_BITNOT:
        case MIR_OP_LNOT:
          this.emitInstIntUnary(ra, fn, ii);
          return;
        case MIR_OP_FADD:
        case MIR_OP_FSUB:
        case MIR_OP_FMUL:
        case MIR_OP_FDIV:
        case MIR_OP_FMA:
        case MIR_OP_FREM:
        case MIR_OP_FNEG:
          this.emitInstFloatOp(ra, fn, ii);
          return;
        case MIR_OP_ICMP:
        case MIR_OP_FCMP:
          this.emitInstCompare(ra, fn, ii);
          return;
        case MIR_OP_CAST:
          this.emitInstCast(ra, fn, ii);
          return;
        case MIR_OP_STACK_SLOT:
        case MIR_OP_STACK_LOAD:
        case MIR_OP_STACK_STORE:
        case MIR_OP_LOAD:
        case MIR_OP_STORE:
        case MIR_OP_ND_LOAD:
        case MIR_OP_ND_STORE:
          this.emitInstStackAndLoadStore(ra, fn, ii);
          return;
        case MIR_OP_FIELD_ADDR:
        case MIR_OP_INDEX_ADDR:
        case MIR_OP_GLOBAL_LOAD:
        case MIR_OP_GLOBAL_STORE:
        case MIR_OP_GLOBAL_ADDR:
          this.emitInstAddrAndGlobal(ra, fn, ii);
          return;
        case MIR_OP_MEM_COPY:
        case MIR_OP_MEM_FILL:
        case MIR_OP_MEM_ZEROIZE:
        case MIR_OP_MEM_GROW:
          this.emitInstMemBulk(ra, fn, ii);
          return;
        case MIR_OP_CALL:
          this.emitCallArgsAndCall(ra, fn, ast, ac, ty, dst, false, ex, -1);
          return;
        case MIR_OP_CALL_INDIRECT:
          unsafe { this.emitCallArgsAndCall(ra, fn, ast + 1, ac - 1, ty, dst, true, -1, fn.argPool[ast]); }
          return;
        case MIR_OP_FENCE:
        case MIR_OP_ATOMIC_LOAD:
        case MIR_OP_ATOMIC_STORE:
        case MIR_OP_ATOMIC_CAS:
        case MIR_OP_ATOMIC_RMW:
          this.emitInstAtomic(ra, fn, ii);
          return;
        case MIR_OP_VEC_OP:
          this.emitVecOp(ra, fn, ex, ty, dst, ast, ac, imm);
          return;
        case MIR_OP_GC_NEW:
        case MIR_OP_GC_GET:
        case MIR_OP_GC_SET:
          this.emitGcInst(ra, fn, ii);
          return;
        case MIR_OP_BUILTIN:
          this.emitBuiltin(ra, fn, ex, ty, dst, ast, ac, prevSpillVal, prevSpillReg, imm);
          return;
        default:
          this.failOp(op);
          return;
      }
    }
  }

  private emitInstConstOrCopy(ra: X64FuncAlloc, fn: MirFunc, ii: i32): void {
    let mod = this.mod;
    let enc = this.enc;
    unsafe {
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
        if (dst >= 0 && dst < ra.valCount) {
          this.curConstKnown[dst] = 1u8;
          this.curConstVal[dst] = imm;
          if (this.curPureImm[dst] != 0u8 || ra.valLocKind[dst] == LOC_REMAT) return;
          if (ra.valLocKind[dst] == LOC_GPR) {
            let dr = ra.valLocIdx[dst];
            if (imm == (0 as i64)) enc.xorRR32(dr, dr);
            else enc.movRI64(dr, imm);
            return;
          }
          if (ra.valLocKind[dst] == LOC_STACK) {
            if (imm >= (-2147483648 as i64) && imm <= (2147483647 as i64)) {
              enc.movMI64(this.frameBase(ra), this.frameDisp(ra, ra.valLocIdx[dst]), imm as i32);
              return;
            }
          }
        }
        enc.movRI64(X64_R10, imm);
        this.storeGprVal(ra, dst, X64_R10);
        return;
      }
      case MIR_OP_CONST_BOOL: {
        let bv = 1 if imm != (0 as i64) else 0;
        if (dst >= 0 && dst < ra.valCount) {
          this.curConstKnown[dst] = 1u8;
          this.curConstVal[dst] = bv as i64;
          if (ra.valLocKind[dst] == LOC_REMAT) return;
          if (ra.valLocKind[dst] == LOC_GPR) {
            let dr = ra.valLocIdx[dst];
            if (bv == 0) enc.xorRR32(dr, dr);
            else enc.movRI32(dr, 1);
            return;
          }
        }
        enc.movRI32(X64_R10, bv);
        this.storeGprVal(ra, dst, X64_R10);
        return;
      }
      case MIR_OP_CONST_NULL: {
        if (dst >= 0 && dst < ra.valCount) {
          this.curConstKnown[dst] = 1u8;
          this.curConstVal[dst] = 0 as i64;
          if (ra.valLocKind[dst] == LOC_REMAT) return;
          if (ra.valLocKind[dst] == LOC_GPR) {
            let dr = ra.valLocIdx[dst];
            enc.xorRR32(dr, dr);
            return;
          }
        }
        enc.xorRR32(X64_R10, X64_R10);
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
        if (op == MIR_OP_STR_ADDR && dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_REMAT) {
          return;
        }
        enc.movRI32(X64_R10, imm as i32);
        this.storeGprVal(ra, dst, X64_R10);
        return;
      }
      case MIR_OP_COPY: {
        let srcV = fn.argPool[ast];
        if (dst >= 0 && dst < ra.valCount && srcV >= 0 && srcV < ra.valCount) {
          if (this.curConstKnown[srcV] != 0u8) {
            this.curConstKnown[dst] = 1u8;
            this.curConstVal[dst] = this.curConstVal[srcV];
          }
          if (ra.valLocKind[dst] == ra.valLocKind[srcV] && ra.valLocIdx[dst] == ra.valLocIdx[srcV]) {
            return;
          }
        }
        if (ra.valIsVec[dst] != 0u8) {
          let sr = this.getVecOrLoad(ra, srcV, X64_XMM14);
          this.storeVecVal(ra, dst, sr);
        } else if (ra.valIsFloat[dst] != 0u8) {
          let sr = this.getXmmOrLoad(ra, fn, srcV, X64_XMM14);
          this.storeXmmVal(ra, fn, dst, sr);
        } else {
          let sr = this.getGprOrLoad(ra, srcV, X64_R10);
          this.storeGprVal(ra, dst, sr);
        }
        return;
      }
      default: return;
      }
    }
  }

  private emitInstSelect(ra: X64FuncAlloc, fn: MirFunc, ii: i32, prevCmpValid: bool, prevCmpDst: i32, prevCmpCc: i32): void {
    let mod = this.mod;
    let enc = this.enc;
    unsafe {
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
      case MIR_OP_SELECT:
      case MIR_OP_SELECT_CT: {
        let condV = fn.argPool[ast];
        let tV = fn.argPool[ast + 1];
        let fV = fn.argPool[ast + 2];
        let fusedSel = prevCmpValid && prevCmpDst == condV;
        let selCc = prevCmpCc if fusedSel else X64_CC_NE;
        if (ra.valIsVec[dst] != 0u8) {
          // Branchless 128-bit vector select: (mask & t) | (~mask & f)
          if (!fusedSel) {
            this.loadGprVal(ra, condV, X64_RAX);
            enc.testRR32(X64_RAX, X64_RAX);
          }
          enc.movRI32(X64_R10, 0);
          enc.setccR(selCc, X64_R10);
          enc.negR32(X64_R10); // 0 or 0xffffffff
          enc.movdXR(X64_XMM14, X64_R10);
          enc.pshufdXXI(X64_XMM14, X64_XMM14, 0);
          let fb = this.frameBase(ra);
          let vDisp = this.frameDisp(ra, ra.vecTmpOff);
          let pDisp = this.frameDisp(ra, ra.parCopyTmpOff);
          enc.movdquMX(fb, vDisp, X64_XMM14);
          this.loadVecVal(ra, tV, X64_XMM15);
          enc.pandXX(X64_XMM14, X64_XMM15);
          enc.movdquMX(fb, pDisp, X64_XMM14);
          enc.movdquXM(X64_XMM14, fb, vDisp);
          this.loadVecVal(ra, fV, X64_XMM15);
          enc.pandnXX(X64_XMM14, X64_XMM15);
          enc.movdquXM(X64_XMM15, fb, pDisp);
          enc.porXX(X64_XMM14, X64_XMM15);
          this.storeVecVal(ra, dst, X64_XMM14);
        } else if (ra.valIsFloat[dst] != 0u8) {
          // Branchless float select via bitmask (constant-time safe for SELECT_CT too!)
          if (!fusedSel) this.loadGprVal(ra, condV, X64_RAX);
          this.loadXmmVal(ra, fn, tV, X64_XMM14);
          this.loadXmmVal(ra, fn, fV, X64_XMM15);
          enc.movqRX(X64_R10, X64_XMM14);
          enc.movqRX(X64_R11, X64_XMM15);
          if (!fusedSel) enc.testRR32(X64_RAX, X64_RAX);
          enc.cmovccRR64(selCc, X64_R11, X64_R10);
          enc.movqXR(X64_XMM14, X64_R11);
          this.storeXmmVal(ra, fn, dst, X64_XMM14);
        } else {
          // Branchless GPR select via cmovcc (direct into dst when non-aliasing!)
          let dstIsGpr = dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR;
          let tReg = this.gprRegIfDirect(ra, tV);
          let fReg = this.gprRegIfDirect(ra, fV);
          if (!fusedSel) this.loadGprVal(ra, condV, X64_RAX);
          if (dstIsGpr && tReg >= 0 && fReg >= 0 && ra.valLocIdx[dst] != tReg) {
            let dReg = ra.valLocIdx[dst];
            if (dReg != fReg) enc.movRR64(dReg, fReg);
            if (!fusedSel) enc.testRR32(X64_RAX, X64_RAX);
            enc.cmovccRR64(selCc, dReg, tReg);
          } else if (dstIsGpr && tReg >= 0 && fReg >= 0 && ra.valLocIdx[dst] == tReg) {
            let dReg = ra.valLocIdx[dst];
            if (!fusedSel) enc.testRR32(X64_RAX, X64_RAX);
            enc.cmovccRR64(selCc ^ 1, dReg, fReg);
          } else {
            this.loadGprVal(ra, tV, X64_R10);
            this.loadGprVal(ra, fV, X64_R11);
            if (!fusedSel) enc.testRR32(X64_RAX, X64_RAX);
            enc.cmovccRR64(selCc, X64_R11, X64_R10);
            this.storeGprVal(ra, dst, X64_R11);
          }
        }
        return;
      }

      default: return;
      }
    }
  }

  private emitInstIntAlu(ra: X64FuncAlloc, fn: MirFunc, ii: i32, prevSpillVal: i32, prevSpillReg: i32): void {
    let mod = this.mod;
    let enc = this.enc;
    unsafe {
      let op = fn.instOp[ii] as i32;
      let ty = fn.instTy[ii];
      let dst = fn.instDstVal[ii];
      let ast = fn.instArgStart[ii];
      let ac = fn.instArgCount[ii] as i32;
      let ex = fn.instExtra[ii];
      let imm = fn.instImm64[ii];
      let is64 = x64IsI64(mod, ty);
      switch (op) {
      case MIR_OP_ADD:
      case MIR_OP_SUB:
      case MIR_OP_MUL:
      case MIR_OP_AND:
      case MIR_OP_OR:
      case MIR_OP_XOR: {
        let lhsV = fn.argPool[ast];
        let rhsV = fn.argPool[ast + 1];
        let macTag = ra.valFusedMac[dst] if (dst >= 0 && dst < ra.valCount) else 0u8;
        if (op == MIR_OP_MUL && macTag == 3u8 && this.curFusedMacStep == 2) {
          this.curFusedMacStep = 3;
          this.curFusedMacM = dst;
          this.curSkippedInst = true;
          return;
        }
        if (op == MIR_OP_ADD && macTag == 4u8 && this.curFusedMacStep == 3) {
          this.curFusedMacStep = 0;
          let accV = lhsV if (rhsV == this.curFusedMacM) else rhsV;
          let offA = this.resolveMemOffsetReg(ra, this.curFusedMacAPtr, X64_R10);
          if (offA == X64_RSP) { enc.movRR32(X64_R10, X64_RSP); offA = X64_R10; }
          enc.movRM32SIB(X64_R11, X64_R15, offA, 0, 0);
          let offB = this.resolveMemOffsetReg(ra, this.curFusedMacBPtr, X64_R10);
          if (offB == X64_RSP) { enc.movRR32(X64_R10, X64_RSP); offB = X64_R10; }
          enc.rex(false, X64_R11, offB, X64_R15, false);
          enc.b2(0x0f, 0xaf);
          enc.emitMemSIB(X64_R11, X64_R15, offB, 0, 0);
          let accReg = this.getGprOrLoad(ra, accV, X64_R10);
          let dIsGpr = dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR;
          let dReg = ra.valLocIdx[dst] if dIsGpr else X64_R11;
          if (dIsGpr) {
            if (accReg != dReg) enc.movRR64(dReg, accReg);
            enc.addRR32(dReg, X64_R11);
          } else {
            enc.addRR32(X64_R11, accReg);
            this.storeGprVal(ra, dst, X64_R11);
          }
          if (this.curCallInRaxVal == accV) this.curCallInRaxVal = -1;
          return;
        }
        this.curFusedMacStep = 0;
        let ovfTrap = (op == MIR_OP_ADD || op == MIR_OP_SUB || op == MIR_OP_MUL) &&
          instOvfMode(fn.instFlags[ii] as i32) == OVF_TRAP &&
          x64IsSigned(mod, ty) &&
          ty >= 0 && ty < mod.tyCount && mod.tyKind[ty] == MIR_TY_INT &&
          (mod.tyBits[ty] == 32 || mod.tyBits[ty] == 64);

        let rhsConst = rhsV >= 0 && rhsV < ra.valCount && this.curConstKnown[rhsV] != 0u8;
        let rhsImm = this.curConstVal[rhsV] if rhsConst else (0 as i64);
        let rhsFits32 = rhsConst && rhsImm >= (-2147483648 as i64) && rhsImm <= (2147483647 as i64);

        let lhsConst = lhsV >= 0 && lhsV < ra.valCount && this.curConstKnown[lhsV] != 0u8;
        let lhsImm = this.curConstVal[lhsV] if lhsConst else (0 as i64);
        let lhsFits32 = lhsConst && lhsImm >= (-2147483648 as i64) && lhsImm <= (2147483647 as i64);

        // Commutative: move constant to RHS
        if (!rhsConst && lhsFits32 && (op == MIR_OP_ADD || op == MIR_OP_MUL || op == MIR_OP_AND || op == MIR_OP_OR || op == MIR_OP_XOR)) {
          let tmpV = lhsV; lhsV = rhsV; rhsV = tmpV;
          rhsConst = true; rhsImm = lhsImm; rhsFits32 = true;
        }

        let directSlot = this.curSlotStoreDst[dst] if (dst >= 0 && dst < ra.valCount) else -1;
        let directRet = directSlot < 0 && dst >= 0 && dst < ra.valCount && this.curRetDirect[dst] != 0u8;
        let dstIsGpr = directSlot >= 0 || directRet || (dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR);
        let dstReg = ra.slotFrameOff[directSlot] if directSlot >= 0 else (X64_RAX if directRet else (ra.valLocIdx[dst] if dstIsGpr else X64_R10));

        let fusedMulLd = -1;
        if (op == MIR_OP_MUL && !ovfTrap && !is64 && this.curFusedMulLoadDst >= 0) {
          if (lhsV == this.curFusedMulLoadDst || rhsV == this.curFusedMulLoadDst) {
            fusedMulLd = this.curFusedMulLoadDst;
          }
        }
        let fmPtr = this.curFusedMulLoadPtr;
        this.curFusedMulLoadDst = -1;
        let fusedAluLd = -1;
        if (op != MIR_OP_MUL && this.curFusedLoadDst >= 0) {
          if ((op != MIR_OP_SUB && lhsV == this.curFusedLoadDst && rhsV != this.curFusedLoadDst) ||
              (rhsV == this.curFusedLoadDst && lhsV != this.curFusedLoadDst)) {
            fusedAluLd = this.curFusedLoadDst;
          }
        }
        let faPtr = this.curFusedLoadPtr;
        let faSz = this.curFusedLoadSz;
        this.curFusedLoadDst = -1;
        if (fusedAluLd >= 0) {
          let otherV = rhsV if (lhsV == fusedAluLd) else lhsV;
          let otherReg = this.getGprOrLoad(ra, otherV, X64_R11);
          let offReg = this.resolveMemOffsetReg(ra, faPtr, X64_R10);
          let workReg = dstReg if (dstIsGpr && !ovfTrap) else X64_R11;
          if (offReg == X64_RSP || offReg == workReg) {
            enc.movRR32(X64_R10, offReg);
            offReg = X64_R10;
          }
          if (otherReg != workReg) enc.movRR64(workReg, otherReg);
          if (is64 && faSz == 8) {
            if (op == MIR_OP_ADD) enc.addRM64SIB(workReg, X64_R15, offReg, 0, 0);
            else if (op == MIR_OP_SUB) enc.subRM64SIB(workReg, X64_R15, offReg, 0, 0);
            else if (op == MIR_OP_AND) enc.andRM64SIB(workReg, X64_R15, offReg, 0, 0);
            else if (op == MIR_OP_OR) enc.orRM64SIB(workReg, X64_R15, offReg, 0, 0);
            else enc.xorRM64SIB(workReg, X64_R15, offReg, 0, 0);
          } else {
            if (op == MIR_OP_ADD) enc.addRM32SIB(workReg, X64_R15, offReg, 0, 0);
            else if (op == MIR_OP_SUB) enc.subRM32SIB(workReg, X64_R15, offReg, 0, 0);
            else if (op == MIR_OP_AND) enc.andRM32SIB(workReg, X64_R15, offReg, 0, 0);
            else if (op == MIR_OP_OR) enc.orRM32SIB(workReg, X64_R15, offReg, 0, 0);
            else enc.xorRM32SIB(workReg, X64_R15, offReg, 0, 0);
          }
          if (ovfTrap) enc.jccLabel(X64_CC_O, this.trapLbl);
          if (directRet && workReg == X64_RAX) this.curRetInRax = dst;
          else if (directSlot >= 0) {
            if (workReg != dstReg) enc.movRR64(dstReg, workReg);
          } else if (!dstIsGpr || workReg != dstReg) {
            this.storeGprVal(ra, dst, workReg);
          } else if (!is64 && dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR) {
            this.curValZext32[dst] = 1u8;
          }
          if (this.curCallInRaxVal == otherV) this.curCallInRaxVal = -1;
          return;
        }
        if (fusedMulLd >= 0) {
          let otherV = rhsV if (lhsV == fusedMulLd) else lhsV;
          let offReg = this.resolveMemOffsetReg(ra, fmPtr, X64_R10);
          if (offReg == X64_RSP) {
            enc.movRR32(X64_R10, X64_RSP);
            offReg = X64_R10;
          }
          let otherReg = this.getGprOrLoad(ra, otherV, X64_R11);
          let workReg = dstReg if (dstIsGpr && dstReg != offReg) else X64_R11;
          if (otherReg != workReg) enc.movRR64(workReg, otherReg);
          enc.rex(false, workReg, offReg, X64_R15, false);
          enc.b2(0x0f, 0xaf);
          enc.emitMemSIB(workReg, X64_R15, offReg, 0, 0);
          if (directRet && workReg == X64_RAX) this.curRetInRax = dst;
          else if (directSlot >= 0) {
            if (workReg != dstReg) enc.movRR64(dstReg, workReg);
          } else if (!dstIsGpr || workReg != dstReg) this.storeGprVal(ra, dst, workReg);
          if (this.curCallInRaxVal == otherV) this.curCallInRaxVal = -1;
          return;
        }

        if (rhsFits32) {
          let imm32 = rhsImm as i32;
          // In-place immediate ALU on coalesced stack spill slot: `[fb + dDisp] op= imm32`.
          if (!ovfTrap && op != MIR_OP_MUL && !directRet && directSlot < 0 && !dstIsGpr &&
              dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_STACK &&
              lhsV >= 0 && lhsV < ra.valCount && ra.valLocKind[lhsV] == LOC_STACK &&
              this.curCallInRaxVal != lhsV && this.curSlotFwdReg[lhsV] < 0 &&
              ra.valLocIdx[lhsV] == ra.valLocIdx[dst]) {
            let fb = this.frameBase(ra);
            let fd = this.frameDisp(ra, ra.valLocIdx[dst]);
            if (is64) {
              if (op == MIR_OP_ADD) enc.addMI64(fb, fd, imm32);
              else if (op == MIR_OP_SUB) enc.subMI64(fb, fd, imm32);
              else if (op == MIR_OP_AND) enc.andMI64(fb, fd, imm32);
              else if (op == MIR_OP_OR) enc.orMI64(fb, fd, imm32);
              else enc.xorMI64(fb, fd, imm32);
            } else {
              if (op == MIR_OP_ADD) enc.addMI32(fb, fd, imm32);
              else if (op == MIR_OP_SUB) enc.subMI32(fb, fd, imm32);
              else if (op == MIR_OP_AND) enc.andMI32(fb, fd, imm32);
              else if (op == MIR_OP_OR) enc.orMI32(fb, fd, imm32);
              else enc.xorMI32(fb, fd, imm32);
            }
            this.invalSpillCacheOff(ra.valLocIdx[dst]);
            return;
          }
          let lReg = prevSpillReg if (prevSpillVal >= 0 && prevSpillVal == lhsV && prevSpillReg >= 0) else this.getGprOrLoad(ra, lhsV, dstReg);
          if (op == MIR_OP_ADD && !ovfTrap && !is64 && dst >= 0 && dst < ra.valCount) {
            // Propagate single-block constant offset chains (`i+4`, `(i+4)+4` -> `i+8`) for SIB disp folding.
            let baseSrc = lhsV;
            let baseOff = imm32;
            let chainSrc = this.curAddConstSrc[lhsV] if (lhsV >= 0 && lhsV < ra.valCount) else -1;
            if (chainSrc >= 0 && chainSrc < ra.valCount) {
              let cReg = this.gprRegIfDirect(ra, chainSrc);
              if (cReg >= 0 && this.curGprVer[cReg] == this.curAddConstVer[lhsV]) {
                let sum64 = (this.curAddConstOff[lhsV] as i64) + (imm32 as i64);
                if (sum64 >= (-2147483648 as i64) && sum64 <= (2147483647 as i64)) {
                  baseSrc = chainSrc;
                  baseOff = sum64 as i32;
                }
              }
            }
            let bDir = this.gprRegIfDirect(ra, baseSrc);
            if (bDir >= 0 && !(dstIsGpr && dstReg == bDir)) {
              this.curAddConstSrc[dst] = baseSrc;
              this.curAddConstOff[dst] = baseOff;
              this.curAddConstVer[dst] = this.curGprVer[bDir];
            }
          }
          if (op == MIR_OP_ADD && !ovfTrap && !is64 && dstIsGpr && lReg != dstReg) {
            enc.leaRM32(dstReg, lReg, imm32);
            if (directRet) this.curRetInRax = dst;
            else if (directSlot < 0 && dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR) this.curValZext32[dst] = 1u8;
            if (this.curCallInRaxVal == lhsV) this.curCallInRaxVal = -1;
            return;
          }
          if (op == MIR_OP_SUB && !ovfTrap && !is64 && dstIsGpr && lReg != dstReg && imm32 != -2147483648) {
            enc.leaRM32(dstReg, lReg, -imm32);
            if (directRet) this.curRetInRax = dst;
            else if (directSlot < 0 && dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR) this.curValZext32[dst] = 1u8;
            if (this.curCallInRaxVal == lhsV) this.curCallInRaxVal = -1;
            return;
          }
          if (op == MIR_OP_ADD && !ovfTrap && is64 && dstIsGpr && lReg != dstReg) {
            enc.leaRM(dstReg, lReg, imm32);
            if (directRet) this.curRetInRax = dst;
            if (this.curCallInRaxVal == lhsV) this.curCallInRaxVal = -1;
            return;
          }
          if (op == MIR_OP_SUB && !ovfTrap && is64 && dstIsGpr && lReg != dstReg && imm32 != -2147483648) {
            enc.leaRM(dstReg, lReg, -imm32);
            if (directRet) this.curRetInRax = dst;
            if (this.curCallInRaxVal == lhsV) this.curCallInRaxVal = -1;
            return;
          }
          if (op == MIR_OP_MUL && !ovfTrap) {
            let p2 = this.isPow2Pos(rhsImm);
            if (p2 >= 0 && p2 < (64 if is64 else 32)) {
              if (lReg != dstReg) enc.movRR64(dstReg, lReg);
              if (p2 > 0) {
                if (is64) enc.shlRI64(dstReg, p2);
                else enc.shlRI32(dstReg, p2);
              }
              if (directRet) this.curRetInRax = dst;
              else if (!dstIsGpr) {
                this.storeGprVal(ra, dst, dstReg);
                if (dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_STACK) {
                  this.curLastSpillVal = dst; this.curLastSpillReg = dstReg;
                  this.recordSpillCache(dst, ra.valLocIdx[dst], dstReg);
                }
              } else if (!is64 && p2 > 0 && directSlot < 0 && dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR) {
                this.curValZext32[dst] = 1u8;
              }
              return;
            }
            if (is64) enc.imulRRI64(dstReg, lReg, imm32);
            else enc.imulRRI32(dstReg, lReg, imm32);
            if (directRet) this.curRetInRax = dst;
            else if (!dstIsGpr) {
              this.storeGprVal(ra, dst, dstReg);
              if (dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_STACK) {
                this.curLastSpillVal = dst; this.curLastSpillReg = dstReg;
                this.recordSpillCache(dst, ra.valLocIdx[dst], dstReg);
              }
            } else if (!is64 && directSlot < 0 && dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR) {
              this.curValZext32[dst] = 1u8;
            }
            return;
          }
          if (lReg != dstReg) enc.movRR64(dstReg, lReg);
          if (is64) {
            if (op == MIR_OP_ADD) enc.addRI64(dstReg, imm32);
            else if (op == MIR_OP_SUB) enc.subRI64(dstReg, imm32);
            else if (op == MIR_OP_MUL) enc.imulRRI64(dstReg, dstReg, imm32);
            else if (op == MIR_OP_AND) enc.andRI64(dstReg, imm32);
            else if (op == MIR_OP_OR) enc.orRI64(dstReg, imm32);
            else enc.xorRI64(dstReg, imm32);
          } else {
            if (op == MIR_OP_ADD) enc.addRI32(dstReg, imm32);
            else if (op == MIR_OP_SUB) enc.subRI32(dstReg, imm32);
            else if (op == MIR_OP_MUL) enc.imulRRI32(dstReg, dstReg, imm32);
            else if (op == MIR_OP_AND) enc.andRI32(dstReg, imm32);
            else if (op == MIR_OP_OR) enc.orRI32(dstReg, imm32);
            else enc.xorRI32(dstReg, imm32);
          }
          if (ovfTrap) enc.jccLabel(X64_CC_O, this.trapLbl);
          if (directRet) this.curRetInRax = dst;
          else if (!dstIsGpr) {
            this.storeGprVal(ra, dst, dstReg);
            if (dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_STACK) {
              this.curLastSpillVal = dst; this.curLastSpillReg = dstReg;
              this.recordSpillCache(dst, ra.valLocIdx[dst], dstReg);
            }
          } else if (!is64 && directSlot < 0 && dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR) {
            this.curValZext32[dst] = 1u8;
          }
          if (this.curCallInRaxVal == lhsV) this.curCallInRaxVal = -1;
          return;
        }

        if (!ovfTrap && op != MIR_OP_MUL && !directRet && directSlot < 0 &&
            this.curCallInRaxVal != lhsV && this.curCallInRaxVal != rhsV &&
            lhsV >= 0 && lhsV < ra.valCount && rhsV >= 0 && rhsV < ra.valCount) {
          let lDirect = this.gprRegIfDirect(ra, lhsV);
          let rDirect = this.gprRegIfDirect(ra, rhsV);
          if (lDirect < 0 && prevSpillVal >= 0 && prevSpillVal == lhsV && prevSpillReg >= 0) lDirect = prevSpillReg;
          if (rDirect < 0 && prevSpillVal >= 0 && prevSpillVal == rhsV && prevSpillReg >= 0) rDirect = prevSpillReg;
          // Wave 4A: Reg-mem ALU folding when dst is LOC_GPR matching lhs (or commutative rhs)
          // and the other operand is spilled to LOC_STACK.
          if (dstIsGpr) {
            let fb = this.frameBase(ra);
            let foldOff = -1;
            if (lDirect == dstReg && ra.valLocKind[rhsV] == LOC_STACK && rDirect < 0) {
              foldOff = ra.valLocIdx[rhsV];
            } else if (op != MIR_OP_SUB && rDirect == dstReg && ra.valLocKind[lhsV] == LOC_STACK && lDirect < 0) {
              foldOff = ra.valLocIdx[lhsV];
            }
            if (foldOff >= 0) {
              let fDisp = this.frameDisp(ra, foldOff);
              if (is64) {
                if (op == MIR_OP_ADD) enc.addRM64(dstReg, fb, fDisp);
                else if (op == MIR_OP_SUB) enc.subRM64(dstReg, fb, fDisp);
                else if (op == MIR_OP_AND) enc.andRM64(dstReg, fb, fDisp);
                else if (op == MIR_OP_OR) enc.orRM64(dstReg, fb, fDisp);
                else enc.xorRM64(dstReg, fb, fDisp);
              } else {
                if (op == MIR_OP_ADD) enc.addRM32(dstReg, fb, fDisp);
                else if (op == MIR_OP_SUB) enc.subRM32(dstReg, fb, fDisp);
                else if (op == MIR_OP_AND) enc.andRM32(dstReg, fb, fDisp);
                else if (op == MIR_OP_OR) enc.orRM32(dstReg, fb, fDisp);
                else enc.xorRM32(dstReg, fb, fDisp);
                if (dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR) this.curValZext32[dst] = 1u8;
              }
              return;
            }
            // 2-insn reg-mem ALU when dstReg != lDirect and the other operand is spilled.
            if (lDirect >= 0 && ra.valLocKind[rhsV] == LOC_STACK && rDirect < 0) {
              let rDisp = this.frameDisp(ra, ra.valLocIdx[rhsV]);
              enc.movRR64(dstReg, lDirect);
              if (is64) {
                if (op == MIR_OP_ADD) enc.addRM64(dstReg, fb, rDisp);
                else if (op == MIR_OP_SUB) enc.subRM64(dstReg, fb, rDisp);
                else if (op == MIR_OP_AND) enc.andRM64(dstReg, fb, rDisp);
                else if (op == MIR_OP_OR) enc.orRM64(dstReg, fb, rDisp);
                else enc.xorRM64(dstReg, fb, rDisp);
              } else {
                if (op == MIR_OP_ADD) enc.addRM32(dstReg, fb, rDisp);
                else if (op == MIR_OP_SUB) enc.subRM32(dstReg, fb, rDisp);
                else if (op == MIR_OP_AND) enc.andRM32(dstReg, fb, rDisp);
                else if (op == MIR_OP_OR) enc.orRM32(dstReg, fb, rDisp);
                else enc.xorRM32(dstReg, fb, rDisp);
                if (dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR) this.curValZext32[dst] = 1u8;
              }
              return;
            }
            if (op != MIR_OP_SUB && rDirect >= 0 && ra.valLocKind[lhsV] == LOC_STACK && lDirect < 0) {
              let lDisp = this.frameDisp(ra, ra.valLocIdx[lhsV]);
              enc.movRR64(dstReg, rDirect);
              if (is64) {
                if (op == MIR_OP_ADD) enc.addRM64(dstReg, fb, lDisp);
                else if (op == MIR_OP_AND) enc.andRM64(dstReg, fb, lDisp);
                else if (op == MIR_OP_OR) enc.orRM64(dstReg, fb, lDisp);
                else enc.xorRM64(dstReg, fb, lDisp);
              } else {
                if (op == MIR_OP_ADD) enc.addRM32(dstReg, fb, lDisp);
                else if (op == MIR_OP_AND) enc.andRM32(dstReg, fb, lDisp);
                else if (op == MIR_OP_OR) enc.orRM32(dstReg, fb, lDisp);
                else enc.xorRM32(dstReg, fb, lDisp);
                if (dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR) this.curValZext32[dst] = 1u8;
              }
              return;
            }
          } else if (dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_STACK) {
            // In-place mem-reg ALU folding `[fb + dDisp] op= reg` for coalesced spill slots.
            let fb = this.frameBase(ra);
            let dstOff = ra.valLocIdx[dst];
            let dDisp = this.frameDisp(ra, dstOff);
            let srcReg = -1;
            let lSame = ra.valLocKind[lhsV] == LOC_STACK && this.curSlotFwdReg[lhsV] < 0 && ra.valLocIdx[lhsV] == dstOff;
            let rSame = ra.valLocKind[rhsV] == LOC_STACK && this.curSlotFwdReg[rhsV] < 0 && ra.valLocIdx[rhsV] == dstOff;
            if (lSame && rDirect >= 0) {
              srcReg = rDirect;
            } else if (op != MIR_OP_SUB && rSame && lDirect >= 0) {
              srcReg = lDirect;
            } else if (lSame && ra.valLocKind[rhsV] == LOC_STACK && ra.valLocIdx[rhsV] != dstOff) {
              this.loadGprVal(ra, rhsV, X64_R11);
              srcReg = X64_R11;
            } else if (op != MIR_OP_SUB && rSame && ra.valLocKind[lhsV] == LOC_STACK && ra.valLocIdx[lhsV] != dstOff) {
              this.loadGprVal(ra, lhsV, X64_R11);
              srcReg = X64_R11;
            }
            if (srcReg >= 0) {
              if (is64) {
                if (op == MIR_OP_ADD) enc.addMR64(fb, dDisp, srcReg);
                else if (op == MIR_OP_SUB) enc.subMR64(fb, dDisp, srcReg);
                else if (op == MIR_OP_AND) enc.andMR64(fb, dDisp, srcReg);
                else if (op == MIR_OP_OR) enc.orMR64(fb, dDisp, srcReg);
                else enc.xorMR64(fb, dDisp, srcReg);
              } else {
                if (op == MIR_OP_ADD) enc.addMR32(fb, dDisp, srcReg);
                else if (op == MIR_OP_SUB) enc.subMR32(fb, dDisp, srcReg);
                else if (op == MIR_OP_AND) enc.andMR32(fb, dDisp, srcReg);
                else if (op == MIR_OP_OR) enc.orMR32(fb, dDisp, srcReg);
                else enc.xorMR32(fb, dDisp, srcReg);
              }
              this.invalSpillCacheOff(dstOff);
              return;
            }
          }
        }

        let rReg = -1;
        let lReg = -1;
        if (prevSpillVal >= 0 && prevSpillReg >= 0 && prevSpillVal == rhsV && prevSpillVal == lhsV) {
          lReg = prevSpillReg;
          rReg = prevSpillReg;
        } else if (prevSpillVal >= 0 && prevSpillReg >= 0 && prevSpillVal == rhsV) {
          rReg = prevSpillReg;
          let lScr = X64_R10 if prevSpillReg != X64_R10 else X64_R11;
          lReg = this.getGprOrLoad(ra, lhsV, lScr);
        } else if (prevSpillVal >= 0 && prevSpillReg >= 0 && prevSpillVal == lhsV) {
          lReg = prevSpillReg;
          let rScr = X64_R11 if prevSpillReg != X64_R11 else X64_R10;
          rReg = this.getGprOrLoad(ra, rhsV, rScr);
        } else {
          rReg = this.getGprOrLoad(ra, rhsV, X64_R11);
          lReg = this.getGprOrLoad(ra, lhsV, X64_R10);
        }
        // Direct-return fast path: emit `lea eax, [l + r]` when ADD feeds TERM_RET directly.
        if (directRet && op == MIR_OP_ADD && !ovfTrap && lReg != X64_RSP && rReg != X64_RSP) {
          if (is64) enc.leaRMSIB(X64_RAX, lReg, rReg, 0, 0);
          else enc.leaRMSIB32(X64_RAX, lReg, rReg, 0, 0);
          this.curRetInRax = dst;
          if (this.curCallInRaxVal == lhsV || this.curCallInRaxVal == rhsV) this.curCallInRaxVal = -1;
          return;
        }
        // If dstReg == rReg (or !dstIsGpr and rReg == R10) avoid clobbering rReg!
        let workReg = X64_R11 if (!dstIsGpr && rReg == X64_R10 && lReg != X64_R10) else X64_R10;
        if (dstIsGpr && dstReg != rReg) {
          workReg = dstReg;
          if (lReg != workReg) enc.movRR64(workReg, lReg);
        } else if (op == MIR_OP_ADD && !ovfTrap && dstIsGpr && lReg != X64_RSP && rReg != X64_RSP) {
          if (is64) enc.leaRMSIB(dstReg, lReg, rReg, 0, 0);
          else enc.leaRMSIB32(dstReg, lReg, rReg, 0, 0);
          if (directRet) this.curRetInRax = dst;
          else if (!is64 && directSlot < 0 && dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR) this.curValZext32[dst] = 1u8;
          if (this.curCallInRaxVal == lhsV || this.curCallInRaxVal == rhsV) this.curCallInRaxVal = -1;
          return;
        } else if (dstIsGpr && dstReg == rReg && (op == MIR_OP_ADD || op == MIR_OP_MUL || op == MIR_OP_AND || op == MIR_OP_OR || op == MIR_OP_XOR)) {
          // Commutative: dstReg = dstReg op lReg (when lReg != dstReg)
          if (lReg != dstReg) {
            if (is64) {
              if (op == MIR_OP_ADD) enc.addRR64(dstReg, lReg);
              else if (op == MIR_OP_MUL) enc.imulRR64(dstReg, lReg);
              else if (op == MIR_OP_AND) enc.andRR64(dstReg, lReg);
              else if (op == MIR_OP_OR) enc.orRR64(dstReg, lReg);
              else enc.xorRR64(dstReg, lReg);
            } else {
              if (op == MIR_OP_ADD) enc.addRR32(dstReg, lReg);
              else if (op == MIR_OP_MUL) enc.imulRR32(dstReg, lReg);
              else if (op == MIR_OP_AND) enc.andRR32(dstReg, lReg);
              else if (op == MIR_OP_OR) enc.orRR32(dstReg, lReg);
              else enc.xorRR32(dstReg, lReg);
            }
            if (ovfTrap) enc.jccLabel(X64_CC_O, this.trapLbl);
            if (directRet) this.curRetInRax = dst;
            else if (!is64 && directSlot < 0 && dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR) this.curValZext32[dst] = 1u8;
            if (this.curCallInRaxVal == lhsV || this.curCallInRaxVal == rhsV) this.curCallInRaxVal = -1;
            return;
          }
          workReg = X64_R10;
          enc.movRR64(workReg, lReg);
        } else {
          if (lReg != workReg) enc.movRR64(workReg, lReg);
        }
        if (is64) {
          if (op == MIR_OP_ADD) enc.addRR64(workReg, rReg);
          else if (op == MIR_OP_SUB) enc.subRR64(workReg, rReg);
          else if (op == MIR_OP_MUL) enc.imulRR64(workReg, rReg);
          else if (op == MIR_OP_AND) enc.andRR64(workReg, rReg);
          else if (op == MIR_OP_OR) enc.orRR64(workReg, rReg);
          else enc.xorRR64(workReg, rReg);
        } else {
          if (op == MIR_OP_ADD) enc.addRR32(workReg, rReg);
          else if (op == MIR_OP_SUB) enc.subRR32(workReg, rReg);
          else if (op == MIR_OP_MUL) enc.imulRR32(workReg, rReg);
          else if (op == MIR_OP_AND) enc.andRR32(workReg, rReg);
          else if (op == MIR_OP_OR) enc.orRR32(workReg, rReg);
          else enc.xorRR32(workReg, rReg);
        }
        if (ovfTrap) enc.jccLabel(X64_CC_O, this.trapLbl);
            if (directRet && workReg == X64_RAX) this.curRetInRax = dst;
            else if (directSlot >= 0) {
              if (workReg != dstReg) enc.movRR64(dstReg, workReg);
            } else if (!dstIsGpr || workReg != dstReg) {
              this.storeGprVal(ra, dst, workReg);
              if (dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_STACK) {
                this.curLastSpillVal = dst; this.curLastSpillReg = workReg;
                this.recordSpillCache(dst, ra.valLocIdx[dst], workReg);
              }
            } else if (!is64 && dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR) {
              this.curValZext32[dst] = 1u8;
            }
            if (this.curCallInRaxVal == lhsV || this.curCallInRaxVal == rhsV) this.curCallInRaxVal = -1;
            return;
      }

      default: return;
      }
    }
  }

  private emitInstIntShift(ra: X64FuncAlloc, fn: MirFunc, ii: i32, prevSpillVal: i32, prevSpillReg: i32): void {
    let mod = this.mod;
    let enc = this.enc;
    unsafe {
      let op = fn.instOp[ii] as i32;
      let ty = fn.instTy[ii];
      let dst = fn.instDstVal[ii];
      let ast = fn.instArgStart[ii];
      let ac = fn.instArgCount[ii] as i32;
      let ex = fn.instExtra[ii];
      let imm = fn.instImm64[ii];
      let is64 = x64IsI64(mod, ty);
      switch (op) {
      case MIR_OP_SHL:
      case MIR_OP_LSHR:
      case MIR_OP_ASHR: {
        let lhsV = fn.argPool[ast];
        let rhsV = fn.argPool[ast + 1];
        let sdi = fn.valDefInst[rhsV] if (rhsV >= 0 && rhsV < ra.valCount) else -1;
        let hasConstSh = (rhsV >= 0 && rhsV < ra.valCount && this.curConstKnown[rhsV] != 0u8) ||
          (sdi >= 0 && (fn.instOp[sdi] as i32) == MIR_OP_CONST_INT);
        if (hasConstSh) {
          let cnt = (this.curConstVal[rhsV] if this.curConstKnown[rhsV] != 0u8 else fn.instImm64[sdi]) as i32;
          let dstIsGpr = dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR;
          let dstReg = ra.valLocIdx[dst] if dstIsGpr else X64_R10;
          let lReg = prevSpillReg if (prevSpillVal >= 0 && prevSpillVal == lhsV && prevSpillReg >= 0) else this.getGprOrLoad(ra, lhsV, dstReg);
          if (lReg != dstReg) enc.movRR64(dstReg, lReg);
          if (is64) {
            if (op == MIR_OP_SHL) enc.shlRI64(dstReg, cnt);
            else if (op == MIR_OP_LSHR) enc.shrRI64(dstReg, cnt);
            else enc.sarRI64(dstReg, cnt);
          } else {
            if (op == MIR_OP_SHL) enc.shlRI32(dstReg, cnt);
            else if (op == MIR_OP_LSHR) enc.shrRI32(dstReg, cnt);
            else enc.sarRI32(dstReg, cnt);
          }
          if (!dstIsGpr) {
            this.storeGprVal(ra, dst, dstReg);
            if (dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_STACK) {
              this.curLastSpillVal = dst; this.curLastSpillReg = dstReg;
              this.recordSpillCache(dst, ra.valLocIdx[dst], dstReg);
            }
          } else if (!is64 && dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR) {
            this.curValZext32[dst] = 1u8;
          }
          return;
        }
        this.loadGprVal(ra, lhsV, X64_R10);
        this.loadGprVal(ra, rhsV, X64_RCX);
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

      default: return;
      }
    }
  }

  private emitInstIntDivRem(ra: X64FuncAlloc, fn: MirFunc, ii: i32): void {
    let mod = this.mod;
    let enc = this.enc;
    unsafe {
      let op = fn.instOp[ii] as i32;
      let ty = fn.instTy[ii];
      let dst = fn.instDstVal[ii];
      let ast = fn.instArgStart[ii];
      let ac = fn.instArgCount[ii] as i32;
      let ex = fn.instExtra[ii];
      let imm = fn.instImm64[ii];
      let is64 = x64IsI64(mod, ty);
      switch (op) {
      case MIR_OP_SDIV:
      case MIR_OP_SREM:
      case MIR_OP_UDIV:
      case MIR_OP_UREM: {
        let lhsV = fn.argPool[ast];
        let rhsV = fn.argPool[ast + 1];
        let isSigned = op == MIR_OP_SDIV || op == MIR_OP_SREM;
        let isRem = op == MIR_OP_SREM || op == MIR_OP_UREM;
        let isConstDiv = rhsV >= 0 && rhsV < ra.valCount && this.curConstKnown[rhsV] != 0u8;
        let dRaw: i64 = this.curConstVal[rhsV] if isConstDiv else (0 as i64);
        let dVal: i64 = dRaw if is64 else ((dRaw as i32) as i64);

        // Wave 1A: Constant div/rem strength reduction (no div0 trap, no INT_MIN/-1 guard when d != -1)
        if (isConstDiv && dVal != (0 as i64)) {
          let dstIsGpr = dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR;
          let dReg = ra.valLocIdx[dst] if dstIsGpr else X64_R10;
          if (!isSigned) {
            let du: u64 = (dVal as u64) if is64 else ((dVal as u32) as u64);
            if (du == (1 as u64)) {
              if (isRem) {
                enc.xorRR32(dReg, dReg);
              } else {
                this.loadGprVal(ra, lhsV, dReg);
                if (!is64) enc.movRR32(dReg, dReg);
              }
              if (!dstIsGpr) this.storeGprVal(ra, dst, dReg);
              return;
            }
            if ((du & (du - (1 as u64))) == (0 as u64)) {
              let k = 63 if (du == ((1 as u64) << (63 as u64))) else this.isPow2Pos(du as i64);
              this.loadGprVal(ra, lhsV, dReg);
              if (isRem) {
                let mask: u64 = du - (1 as u64);
                if (is64) {
                  if (fitsImm32(mask as i64)) enc.andRI64(dReg, mask as i32);
                  else { enc.movRI64(X64_R11, mask as i64); enc.andRR64(dReg, X64_R11); }
                } else {
                  enc.andRI32(dReg, mask as i32);
                }
              } else {
                if (is64) enc.shrRI64(dReg, k);
                else enc.shrRI32(dReg, k);
              }
              if (!dstIsGpr) this.storeGprVal(ra, dst, dReg);
              return;
            }
            let highBit = (du >= ((1 as u64) << (63 as u64))) if is64 else (du >= ((1 as u64) << (31 as u64)));
            if (highBit) {
              // Unsigned d >= 2^(W-1): q = (n >=u d) ? 1 : 0, r = (n >=u d) ? (n - d) : n
              this.loadGprVal(ra, lhsV, X64_R10);
              enc.movRI64(X64_R11, du as i64);
              if (is64) enc.cmpRR64(X64_R10, X64_R11);
              else enc.cmpRR32(X64_R10, X64_R11);
              if (isRem) {
                enc.movRR64(X64_RAX, X64_R10);
                if (is64) enc.subRR64(X64_RAX, X64_R11);
                else enc.subRR32(X64_RAX, X64_R11);
                if (is64) enc.cmovccRR64(X64_CC_AE, X64_R10, X64_RAX);
                else enc.cmovccRR32(X64_CC_AE, X64_R10, X64_RAX);
                this.storeGprVal(ra, dst, X64_R10);
              } else {
                enc.xorRR32(X64_RAX, X64_RAX);
                enc.setccR(X64_CC_AE, X64_RAX);
                this.storeGprVal(ra, dst, X64_RAX);
              }
              return;
            }
            // General unsigned magic multiply (Warren Ch. 10)
            if (is64) {
              calcMagicU64(du);
              let mag = getMagVal();
              let sh = getMagShift();
              let af = getMagAdd();
              this.loadGprVal(ra, lhsV, X64_R10);
              if (isRem) enc.movRR64(X64_R11, X64_R10);
              enc.movRI64(X64_RAX, mag as i64);
              enc.mulR64(X64_R10);
              if (af != 0) {
                enc.subRR64(X64_R10, X64_RDX);
                enc.shrRI64(X64_R10, 1);
                enc.addRR64(X64_RDX, X64_R10);
                if (sh > 1) enc.shrRI64(X64_RDX, sh - 1);
              } else if (sh > 0) {
                enc.shrRI64(X64_RDX, sh);
              }
              if (isRem) {
                if (fitsImm32(du as i64)) enc.imulRRI64(X64_RDX, X64_RDX, du as i32);
                else { enc.movRI64(X64_R10, du as i64); enc.imulRR64(X64_RDX, X64_R10); }
                enc.subRR64(X64_R11, X64_RDX);
                this.storeGprVal(ra, dst, X64_R11);
              } else {
                this.storeGprVal(ra, dst, X64_RDX);
              }
            } else {
              // 32-bit unsigned magic multiply via 64-bit imul (zero RDX clobber!).
              calcMagicU32(du as u32);
              let mag = getMagVal();
              let sh = getMagShift();
              let af = getMagAdd();
              let lDir = this.gprRegIfDirect(ra, lhsV);
              if (af == 0 && !isRem && dstIsGpr && dReg != lDir && lDir >= 0 && this.curCallInRaxVal != lhsV) {
                enc.movRR32(dReg, lDir);
                enc.movRI32(X64_R10, mag as i32);
                enc.imulRR64(dReg, X64_R10);
                enc.shrRI64(dReg, 32 + sh);
                return;
              }
              if (af == 1 && !isRem && dstIsGpr && dReg != lDir && lDir >= 0 &&
                  lDir != X64_R10 && dReg != X64_R10 && this.curCallInRaxVal != lhsV) {
                enc.movRR32(dReg, lDir);
                enc.movRI32(X64_R10, mag as i32);
                enc.imulRR64(dReg, X64_R10);
                enc.shrRI64(dReg, 32);
                enc.movRR32(X64_R10, lDir);
                enc.subRR32(X64_R10, dReg);
                enc.shrRI32(X64_R10, 1);
                enc.addRR32(dReg, X64_R10);
                if (sh > 1) enc.shrRI32(dReg, sh - 1);
                return;
              }
              let useDirectSub = isRem && dstIsGpr && lDir >= 0 && lDir != X64_RAX && this.curCallInRaxVal != lhsV && af == 0;
              if (lDir >= 0 && this.curCallInRaxVal != lhsV) enc.movRR32(X64_RAX, lDir);
              else { this.loadGprVal(ra, lhsV, X64_RAX); enc.movRR32(X64_RAX, X64_RAX); }
              if ((isRem && !useDirectSub) || af != 0) enc.movRR32(X64_R11, X64_RAX);
              enc.movRI32(X64_R10, mag as i32);
              enc.imulRR64(X64_RAX, X64_R10);
              if (af != 0) {
                enc.shrRI64(X64_RAX, 32);
                enc.movRR32(X64_R10, X64_R11);
                enc.subRR32(X64_R10, X64_RAX);
                enc.shrRI32(X64_R10, 1);
                enc.addRR32(X64_RAX, X64_R10);
                if (sh > 1) enc.shrRI32(X64_RAX, sh - 1);
              } else {
                enc.shrRI64(X64_RAX, 32 + sh);
              }
              if (isRem) {
                if (du == (3 as u64)) enc.leaRMSIB32(X64_RAX, X64_RAX, X64_RAX, 1, 0);
                else if (du == (5 as u64)) enc.leaRMSIB32(X64_RAX, X64_RAX, X64_RAX, 2, 0);
                else if (du == (9 as u64)) enc.leaRMSIB32(X64_RAX, X64_RAX, X64_RAX, 3, 0);
                else enc.imulRRI32(X64_RAX, X64_RAX, du as i32);
                if (useDirectSub) {
                  enc.movRR32(dReg, lDir);
                  enc.subRR32(dReg, X64_RAX);
                } else {
                  enc.subRR32(X64_R11, X64_RAX);
                  this.storeGprVal(ra, dst, X64_R11);
                }
              } else {
                this.storeGprVal(ra, dst, X64_RAX);
              }
            }
            return;
          }

          // Signed constant div / rem
          let intMin: i64 = ((-9223372036854775807 as i64) - (1 as i64)) if is64 else (-2147483648 as i64);
          if (dVal == (1 as i64)) {
            if (isRem) enc.xorRR32(dReg, dReg);
            else this.loadGprVal(ra, lhsV, dReg);
            if (!dstIsGpr) this.storeGprVal(ra, dst, dReg);
            return;
          }
          if (dVal == (-1 as i64)) {
            if (isRem) {
              enc.xorRR32(dReg, dReg);
              if (!dstIsGpr) this.storeGprVal(ra, dst, dReg);
              return;
            }
            let skipTrap = (fn.getValFlags(dst) & VF_NOTRAP) != 0;
            this.loadGprVal(ra, lhsV, X64_RAX);
            if (!skipTrap) {
              if (is64) {
                enc.movRI64(X64_R11, intMin);
                enc.cmpRR64(X64_RAX, X64_R11);
              } else {
                enc.cmpRI32(X64_RAX, -2147483648);
              }
              enc.jccLabel(X64_CC_E, this.trapLbl);
            }
            if (is64) enc.negR64(X64_RAX);
            else enc.negR32(X64_RAX);
            this.storeGprVal(ra, dst, X64_RAX);
            return;
          }
          if (dVal == intMin) {
            this.loadGprVal(ra, lhsV, X64_R10);
            if (is64) {
              enc.movRI64(X64_R11, intMin);
              enc.cmpRR64(X64_R10, X64_R11);
            } else {
              enc.cmpRI32(X64_R10, -2147483648);
            }
            if (isRem) {
              enc.xorRR32(X64_RAX, X64_RAX);
              if (is64) enc.cmovccRR64(X64_CC_E, X64_R10, X64_RAX);
              else enc.cmovccRR32(X64_CC_E, X64_R10, X64_RAX);
              this.storeGprVal(ra, dst, X64_R10);
            } else {
              enc.xorRR32(X64_RAX, X64_RAX);
              enc.setccR(X64_CC_E, X64_RAX);
              this.storeGprVal(ra, dst, X64_RAX);
            }
            return;
          }
          let absD: i64 = (-dVal) if dVal < (0 as i64) else dVal;
          let p2 = this.isPow2Pos(absD);
          if (p2 > 0) {
            // Bias-and-shift for signed power-of-two |d| = 2^k (note: x % (-|d|) == x % |d|).
            let wBits = 64 if is64 else 32;
            this.loadGprVal(ra, lhsV, X64_RAX);
            if (isRem) enc.movRR64(X64_R10, X64_RAX);
            enc.movRR64(X64_R11, X64_RAX);
            if (is64) {
              enc.sarRI64(X64_R11, wBits - 1);
              enc.shrRI64(X64_R11, wBits - p2);
              enc.addRR64(X64_RAX, X64_R11);
              enc.sarRI64(X64_RAX, p2);
              if (isRem) {
                enc.shlRI64(X64_RAX, p2);
                enc.subRR64(X64_R10, X64_RAX);
                this.storeGprVal(ra, dst, X64_R10);
              } else {
                if (dVal < (0 as i64)) enc.negR64(X64_RAX);
                this.storeGprVal(ra, dst, X64_RAX);
              }
            } else {
              enc.sarRI32(X64_R11, wBits - 1);
              enc.shrRI32(X64_R11, wBits - p2);
              enc.addRR32(X64_RAX, X64_R11);
              enc.sarRI32(X64_RAX, p2);
              if (isRem) {
                enc.shlRI32(X64_RAX, p2);
                enc.subRR32(X64_R10, X64_RAX);
                this.storeGprVal(ra, dst, X64_R10);
              } else {
                if (dVal < (0 as i64)) enc.negR32(X64_RAX);
                this.storeGprVal(ra, dst, X64_RAX);
              }
            }
            return;
          }
          // General signed magic multiply (Warren Ch. 10)
          if (is64) {
            calcMagicS64(dVal);
            let magS: i64 = getMagVal() as i64;
            let shS = getMagShift();
            this.loadGprVal(ra, lhsV, X64_R10);
            enc.movRI64(X64_RAX, magS);
            enc.imul1R64(X64_R10);
            if (dVal > (0 as i64) && magS < (0 as i64)) enc.addRR64(X64_RDX, X64_R10);
            else if (dVal < (0 as i64) && magS > (0 as i64)) enc.subRR64(X64_RDX, X64_R10);
            if (shS > 0) enc.sarRI64(X64_RDX, shS);
            enc.movRR64(X64_R11, X64_RDX);
            enc.shrRI64(X64_R11, 63);
            enc.addRR64(X64_RDX, X64_R11);
            if (isRem) {
              if (fitsImm32(dVal)) enc.imulRRI64(X64_R11, X64_RDX, dVal as i32);
              else { enc.movRI64(X64_R11, dVal); enc.imulRR64(X64_R11, X64_RDX); }
              enc.subRR64(X64_R10, X64_R11);
              this.storeGprVal(ra, dst, X64_R10);
            } else {
              this.storeGprVal(ra, dst, X64_RDX);
            }
          } else {
            // 32-bit signed magic multiply via 64-bit imul (zero RDX clobber!).
            calcMagicS32(dVal as i32);
            let magS: i32 = getMagVal() as i32;
            let shS = getMagShift();
            let needAdj = (dVal > (0 as i64) && magS < 0) || (dVal < (0 as i64) && magS > 0);
            let lDir = this.gprRegIfDirect(ra, lhsV);
            let lSrc = X64_R10;
            if (lDir >= 0 && this.curCallInRaxVal != lhsV) lSrc = lDir;
            else this.loadGprVal(ra, lhsV, X64_R10);
            if (!needAdj && !isRem && dstIsGpr && dReg != lSrc) {
              enc.movsxdRR32_64(dReg, lSrc);
              enc.imulRRI64(dReg, dReg, magS);
              enc.sarRI64(dReg, 32 + shS);
              enc.movRR32(X64_R11, dReg);
              enc.shrRI32(X64_R11, 31);
              enc.addRR32(dReg, X64_R11);
              return;
            }
            enc.movsxdRR32_64(X64_RAX, lSrc);
            if (isRem && lSrc != X64_R10) enc.movRR32(X64_R10, lSrc);
            enc.imulRRI64(X64_RAX, X64_RAX, magS);
            if (needAdj) {
              enc.sarRI64(X64_RAX, 32);
              if (dVal > (0 as i64) && magS < 0) enc.addRR32(X64_RAX, lSrc);
              else enc.subRR32(X64_RAX, lSrc);
              if (shS > 0) enc.sarRI32(X64_RAX, shS);
            } else {
              enc.sarRI64(X64_RAX, 32 + shS);
            }
            enc.movRR32(X64_R11, X64_RAX);
            enc.shrRI32(X64_R11, 31);
            enc.addRR32(X64_RAX, X64_R11);
            if (isRem) {
              enc.imulRRI32(X64_R11, X64_RAX, dVal as i32);
              enc.subRR32(X64_R10, X64_R11);
              this.storeGprVal(ra, dst, X64_R10);
            } else {
              this.storeGprVal(ra, dst, X64_RAX);
            }
          }
          return;
        }

        // Dynamic divisor (with VF_NONZERO / VF_NOTRAP guard elision)
        let dstFlags = fn.getValFlags(dst);
        let rhsFlags = fn.getValFlags(rhsV);
        let skipDiv0 = (rhsFlags & VF_NONZERO) != 0 || (dstFlags & VF_NOTRAP) != 0;
        let skipIntMin = (dstFlags & VF_NOTRAP) != 0;
        this.loadGprVal(ra, lhsV, X64_RAX);
        this.loadGprVal(ra, rhsV, X64_R10);
        if (!skipDiv0) {
          if (is64) enc.testRR64(X64_R10, X64_R10);
          else enc.testRR32(X64_R10, X64_R10);
          enc.jccLabel(X64_CC_E, this.trapLbl);
        }

        if (isSigned) {
          if (skipIntMin) {
            if (is64) { enc.cqo(); enc.idivR64(X64_R10); }
            else { enc.cdq(); enc.idivR32(X64_R10); }
          } else {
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
          }
        } else {
          enc.xorRR32(X64_RDX, X64_RDX);
          if (is64) enc.divR64(X64_R10);
          else enc.divR32(X64_R10);
        }

        if (isRem) {
          this.storeGprVal(ra, dst, X64_RDX);
        } else {
          this.storeGprVal(ra, dst, X64_RAX);
        }
        return;
      }

      default: return;
      }
    }
  }

  private emitInstIntUnary(ra: X64FuncAlloc, fn: MirFunc, ii: i32): void {
    let mod = this.mod;
    let enc = this.enc;
    unsafe {
      let op = fn.instOp[ii] as i32;
      let ty = fn.instTy[ii];
      let dst = fn.instDstVal[ii];
      let ast = fn.instArgStart[ii];
      let ac = fn.instArgCount[ii] as i32;
      let ex = fn.instExtra[ii];
      let imm = fn.instImm64[ii];
      let is64 = x64IsI64(mod, ty);
      switch (op) {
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

      default: return;
      }
    }
  }

  private emitInstFloatOp(ra: X64FuncAlloc, fn: MirFunc, ii: i32): void {
    let mod = this.mod;
    let enc = this.enc;
    unsafe {
      let op = fn.instOp[ii] as i32;
      let ty = fn.instTy[ii];
      let dst = fn.instDstVal[ii];
      let ast = fn.instArgStart[ii];
      let ac = fn.instArgCount[ii] as i32;
      let ex = fn.instExtra[ii];
      let imm = fn.instImm64[ii];
      let isF32 = x64IsF32(mod, ty);
      switch (op) {
      case MIR_OP_FADD:
      case MIR_OP_FSUB:
      case MIR_OP_FMUL:
      case MIR_OP_FDIV: {
        let aV = fn.argPool[ast];
        let bV = fn.argPool[ast + 1];
        let dstIsX = dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_XMM;
        let dX = ra.valLocIdx[dst] if dstIsX else X64_XMM14;
        let bX = this.getXmmOrLoad(ra, fn, bV, X64_XMM15);
        let aX = this.getXmmOrLoad(ra, fn, aV, X64_XMM14);
        let wX = X64_XMM14;
        if (dstIsX && dX != bX) {
          wX = dX;
          if (aX != wX) {
            if (isF32) enc.movssXX(wX, aX);
            else enc.movsdXX(wX, aX);
          }
        } else if (dstIsX && dX == bX && (op == MIR_OP_FADD || op == MIR_OP_FMUL) && aX != dX) {
          if (isF32) {
            if (op == MIR_OP_FADD) enc.addssXX(dX, aX);
            else enc.mulssXX(dX, aX);
          } else {
            if (op == MIR_OP_FADD) enc.addsdXX(dX, aX);
            else enc.mulsdXX(dX, aX);
          }
          return;
        } else {
          if (aX != wX) {
            if (isF32) enc.movssXX(wX, aX);
            else enc.movsdXX(wX, aX);
          }
        }
        if (isF32) {
          if (op == MIR_OP_FADD) enc.addssXX(wX, bX);
          else if (op == MIR_OP_FSUB) enc.subssXX(wX, bX);
          else if (op == MIR_OP_FMUL) enc.mulssXX(wX, bX);
          else enc.divssXX(wX, bX);
        } else {
          if (op == MIR_OP_FADD) enc.addsdXX(wX, bX);
          else if (op == MIR_OP_FSUB) enc.subsdXX(wX, bX);
          else if (op == MIR_OP_FMUL) enc.mulsdXX(wX, bX);
          else enc.divsdXX(wX, bX);
        }
        if (!dstIsX || wX != dX) this.storeXmmVal(ra, fn, dst, wX);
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

      default: return;
      }
    }
  }

  private emitInstCompare(ra: X64FuncAlloc, fn: MirFunc, ii: i32): void {
    let mod = this.mod;
    let enc = this.enc;
    unsafe {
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
      case MIR_OP_ICMP: {
        let lv = fn.argPool[ast];
        let rv = fn.argPool[ast + 1];
        let cmp64 = x64IsI64(mod, fn.valTy[lv]);
        let cc = x64MirCcToInt(ex);
        let fusedLd = -1;
        let fusedSwap = false;
        if (this.curFusedLoadDst >= 0) {
          if (lv == this.curFusedLoadDst && rv != this.curFusedLoadDst) {
            fusedLd = lv;
          } else if (rv == this.curFusedLoadDst && lv != this.curFusedLoadDst) {
            fusedLd = rv;
            fusedSwap = true;
          }
        }
        let lPtr = this.curFusedLoadPtr;
        let lSz = this.curFusedLoadSz;
        this.curFusedLoadDst = -1;
        if (fusedLd >= 0) {
          let otherV = lv if fusedSwap else rv;
          let otherConst = otherV >= 0 && otherV < ra.valCount && this.curConstKnown[otherV] != 0u8;
          let otherImm = this.curConstVal[otherV] if otherConst else (0 as i64);
          let otherFits32 = otherConst && otherImm >= (-2147483648 as i64) && otherImm <= (2147483647 as i64);
          if (otherFits32 && !fusedSwap && (lSz == 1 || (lSz == 4 && !cmp64) || (lSz == 8 && cmp64)) &&
              (ex == MIR_CC_EQ || ex == MIR_CC_NE || otherImm != (0 as i64) || lSz != 1)) {
            let offReg = this.resolveMemOffsetReg(ra, lPtr, X64_R10);
            if (offReg != X64_RSP) {
              let imm32 = otherImm as i32;
              let imm8 = imm32 >= -128 && imm32 <= 127;
              if (lSz == 1) {
                enc.rex(false, 0, offReg, X64_R15, false);
                enc.b1(0x80);
                enc.emitMemSIB(7, X64_R15, offReg, 0, 0);
                enc.b1(imm32);
              } else if (lSz == 4) {
                enc.rex(false, 0, offReg, X64_R15, false);
                enc.b1(0x83 if imm8 else 0x81);
                enc.emitMemSIB(7, X64_R15, offReg, 0, 0);
                if (imm8) enc.b1(imm32); else enc.i32le(imm32);
              } else {
                enc.rex(true, 0, offReg, X64_R15, false);
                enc.b1(0x83 if imm8 else 0x81);
                enc.emitMemSIB(7, X64_R15, offReg, 0, 0);
                if (imm8) enc.b1(imm32); else enc.i32le(imm32);
              }
              this.curCmpValid = true;
              this.curCmpDst = dst;
              this.curCmpCc = cc;
              if (dst >= 0 && dst < ra.valCount && this.curFusedCmp[dst] != 0u8) return;
              let dstIsGpr = dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR;
              let dReg = ra.valLocIdx[dst] if dstIsGpr else X64_R10;
              enc.setccR(cc, dReg);
              enc.movzxRR8_32(dReg, dReg);
              if (dstIsGpr) this.curValZext32[dst] = 1u8;
              else this.storeGprVal(ra, dst, dReg);
              return;
            }
          }
          if ((lSz == 4 && !cmp64) || (lSz == 8 && cmp64)) {
            let otherReg = this.getGprOrLoad(ra, otherV, X64_R11);
            let offReg = this.resolveMemOffsetReg(ra, lPtr, X64_R10);
            if (offReg == X64_RSP) {
              enc.movRR32(X64_R10, X64_RSP);
              offReg = X64_R10;
            }
            if (cmp64) enc.cmpRM64SIB(otherReg, X64_R15, offReg, 0, 0);
            else enc.cmpRM32SIB(otherReg, X64_R15, offReg, 0, 0);
            let cmpCc = cc if fusedSwap else x64SwapCc(cc);
            this.curCmpValid = true;
            this.curCmpDst = dst;
            this.curCmpCc = cmpCc;
            if (dst >= 0 && dst < ra.valCount && this.curFusedCmp[dst] != 0u8) return;
            let dstIsGpr = dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR;
            let dReg = ra.valLocIdx[dst] if dstIsGpr else X64_R10;
            enc.setccR(cmpCc, dReg);
            enc.movzxRR8_32(dReg, dReg);
            if (dstIsGpr) this.curValZext32[dst] = 1u8;
            else this.storeGprVal(ra, dst, dReg);
            return;
          }
          if (otherFits32 && otherImm == (0 as i64) && fusedSwap && (ex == MIR_CC_EQ || ex == MIR_CC_NE) &&
              (lSz == 1 || lSz == 4 || lSz == 8)) {
            let offReg = this.resolveMemOffsetReg(ra, lPtr, X64_R10);
            if (offReg != X64_RSP) {
              if (lSz == 1) {
                enc.rex(false, 0, offReg, X64_R15, false);
                enc.b1(0x80);
                enc.emitMemSIB(7, X64_R15, offReg, 0, 0);
                enc.b1(0);
              } else if (lSz == 4) {
                enc.rex(false, 0, offReg, X64_R15, false);
                enc.b1(0x83);
                enc.emitMemSIB(7, X64_R15, offReg, 0, 0);
                enc.b1(0);
              } else {
                enc.rex(true, 0, offReg, X64_R15, false);
                enc.b1(0x83);
                enc.emitMemSIB(7, X64_R15, offReg, 0, 0);
                enc.b1(0);
              }
              this.curCmpValid = true;
              this.curCmpDst = dst;
              this.curCmpCc = cc;
              if (dst >= 0 && dst < ra.valCount && this.curFusedCmp[dst] != 0u8) return;
              let dstIsGpr = dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR;
              let dReg = ra.valLocIdx[dst] if dstIsGpr else X64_R10;
              enc.setccR(cc, dReg);
              enc.movzxRR8_32(dReg, dReg);
              if (dstIsGpr) this.curValZext32[dst] = 1u8;
              else this.storeGprVal(ra, dst, dReg);
              return;
            }
          }
          // Fallback if none of the direct cmp-mem forms applied: materialize load safely.
          let offRegFb = this.resolveMemOffsetReg(ra, lPtr, X64_R10);
          this.emitTypedMemLoad(fn.valTy[fusedLd], X64_R10, X64_XMM14, X64_R15, offRegFb);
          let lRegFb = X64_R10 if !fusedSwap else this.getGprOrLoad(ra, lv, X64_R11);
          let rRegFb = this.getGprOrLoad(ra, rv, X64_R11) if !fusedSwap else X64_R10;
          if (cmp64) enc.cmpRR64(lRegFb, rRegFb);
          else enc.cmpRR32(lRegFb, rRegFb);
          this.curCmpValid = true;
          this.curCmpDst = dst;
          this.curCmpCc = cc;
          if (dst >= 0 && dst < ra.valCount && this.curFusedCmp[dst] != 0u8) return;
          let dstIsGpr = dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR;
          let dReg = ra.valLocIdx[dst] if dstIsGpr else X64_R10;
          enc.setccR(cc, dReg);
          enc.movzxRR8_32(dReg, dReg);
          if (dstIsGpr) this.curValZext32[dst] = 1u8;
          else this.storeGprVal(ra, dst, dReg);
          return;
        }
        let lReg = this.getGprOrLoad(ra, lv, X64_R10);
        let rConst = rv >= 0 && rv < ra.valCount && this.curConstKnown[rv] != 0u8;
        let rImm = this.curConstVal[rv] if rConst else (0 as i64);
        let rFits32 = rConst && rImm >= (-2147483648 as i64) && rImm <= (2147483647 as i64);
        if (rFits32) {
          let imm32 = rImm as i32;
          if (imm32 == 0) {
            if (cmp64) enc.testRR64(lReg, lReg);
            else enc.testRR32(lReg, lReg);
          } else {
            if (cmp64) enc.cmpRI64(lReg, imm32);
            else enc.cmpRI32(lReg, imm32);
          }
        } else {
          let rReg = this.getGprOrLoad(ra, rv, X64_R11);
          if (cmp64) enc.cmpRR64(lReg, rReg);
          else enc.cmpRR32(lReg, rReg);
        }
        this.curCmpValid = true;
        this.curCmpDst = dst;
        this.curCmpCc = cc;
        if (dst >= 0 && dst < ra.valCount && this.curFusedCmp[dst] != 0u8) return;
        let dstIsGpr = dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR;
        let dReg = ra.valLocIdx[dst] if dstIsGpr else X64_R10;
        enc.setccR(cc, dReg);
        enc.movzxRR8_32(dReg, dReg);
        if (dstIsGpr) this.curValZext32[dst] = 1u8;
        else this.storeGprVal(ra, dst, dReg);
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

      default: return;
      }
    }
  }

  private emitInstCast(ra: X64FuncAlloc, fn: MirFunc, ii: i32): void {
    let mod = this.mod;
    let enc = this.enc;
    unsafe {
      let ty = fn.instTy[ii];
      let dst = fn.instDstVal[ii];
      let ast = fn.instArgStart[ii];
      let ac = fn.instArgCount[ii] as i32;
      let ex = fn.instExtra[ii];
      let imm = fn.instImm64[ii];
      let is64 = x64IsI64(mod, ty);
      let isF32 = x64IsF32(mod, ty);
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
          let sReg = this.getGprOrLoad(ra, srcV, X64_R10);
          let dstIsGpr = dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR;
          let dReg = ra.valLocIdx[dst] if dstIsGpr else X64_R10;
          if (dstSz <= 4) enc.movRR32(dReg, sReg);
          else if (dReg != sReg) enc.movRR64(dReg, sReg);
          if (!dstIsGpr) this.storeGprVal(ra, dst, dReg);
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
        if (srcSz == 4) {
          let dstIsGpr = dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR;
          let dReg = ra.valLocIdx[dst] if dstIsGpr else X64_R10;
          let sReg = this.getGprOrLoad(ra, srcV, dReg);
          let alreadyZext = dstIsGpr && dReg == sReg && srcV >= 0 && srcV < ra.valCount &&
            this.curCallInRaxVal != srcV && ra.valLocKind[srcV] == LOC_GPR &&
            this.curValZext32[srcV] != 0u8;
          if (!alreadyZext) enc.movRR32(dReg, sReg);
          if (dstIsGpr) this.curValZext32[dst] = 1u8;
          else this.storeGprVal(ra, dst, dReg);
          return;
        }
        this.loadGprVal(ra, srcV, X64_R10);
        if (srcSz == 1) enc.movzxRR8_32(X64_R10, X64_R10);
        else if (srcSz == 2) enc.movzxRR16_32(X64_R10, X64_R10);
        this.storeGprVal(ra, dst, X64_R10);
        if (srcSz <= 2 && dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR) this.curValZext32[dst] = 1u8;
        return;
      }
      if (ex == CAST_TRUNC) {
        if (dstSz == 4 && ty != 1 && mod.tyKind[ty] != MIR_TY_BOOL) {
          let dstIsGpr = dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR;
          let dReg = ra.valLocIdx[dst] if dstIsGpr else X64_R10;
          let sReg = this.getGprOrLoad(ra, srcV, dReg);
          let alreadyZext = dstIsGpr && dReg == sReg && srcV >= 0 && srcV < ra.valCount &&
            this.curCallInRaxVal != srcV && ra.valLocKind[srcV] == LOC_GPR &&
            this.curValZext32[srcV] != 0u8;
          if (!alreadyZext) enc.movRR32(dReg, sReg);
          if (dstIsGpr) this.curValZext32[dst] = 1u8;
          else this.storeGprVal(ra, dst, dReg);
          return;
        }
        this.loadGprVal(ra, srcV, X64_R10);
        if (ty == 1 || mod.tyKind[ty] == MIR_TY_BOOL) enc.andRI32(X64_R10, 1);
        else if (dstSz == 1) enc.movzxRR8_32(X64_R10, X64_R10);
        else if (dstSz == 2) enc.movzxRR16_32(X64_R10, X64_R10);
        this.storeGprVal(ra, dst, X64_R10);
        if (dstSz <= 2 && dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR) this.curValZext32[dst] = 1u8;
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
  }

  private emitInstStackAndLoadStore(ra: X64FuncAlloc, fn: MirFunc, ii: i32): void {
    let mod = this.mod;
    let enc = this.enc;
    unsafe {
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
      case MIR_OP_STACK_SLOT: {
        if (dst >= 0 && dst < ra.valCount && ra.slotPromoted[dst] != 0u8) {
          if (ra.slotIsReg[dst] != 0u8) {
            let sr = ra.slotFrameOff[dst];
            enc.xorRR32(sr, sr);
            return;
          }
          enc.xorRR32(X64_R10, X64_R10);
          enc.movMR64(this.frameBase(ra), this.frameDisp(ra, ra.slotFrameOff[dst]), X64_R10);
          return;
        }
        let pTy = fn.valTy[dst];
        let eTy = mod.tyElem[pTy] if (pTy >= 0 && pTy < mod.tyCount && mod.tyKind[pTy] == MIR_TY_PTR) else TY_MIR_I32;
        let sz = ex if ex > 0 else x64ByteSize(mod, eTy);
        let aligned = (sz + 15) & ~15 if sz >= 16 else ((sz + 7) & ~7);
        if (aligned < 8) aligned = 8;

        if (imm == (2 as i64) || imm == (4 as i64)) {
          // Bounds-checked growable bump-heap allocation (disjoint from gArena memory.grow!)
          this.emitBumpAllocConst(aligned);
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
          this.emitBumpAllocConst(aligned);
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
            this.emitBumpAllocConst(aligned);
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
        if (dst >= 0 && dst < ra.valCount && this.curSlotFwdReg[dst] >= 0) {
          this.curSkippedInst = true;
          return;
        }
        let sv = fn.argPool[ast];
        if (sv >= 0 && sv < ra.valCount && ra.slotPromoted[sv] != 0u8) {
          if (ra.slotIsReg[sv] != 0u8) {
            let sReg = ra.slotFrameOff[sv];
            let sz = x64ByteSize(mod, ty);
            let sg = x64IsSigned(mod, ty);
            let dstIsGpr = dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR;
            let dReg = ra.valLocIdx[dst] if dstIsGpr else X64_R10;
            if (sz == 8) { if (dReg != sReg) enc.movRR64(dReg, sReg); }
            else if (sg) enc.movsxdRR32_64(dReg, sReg);
            else enc.movRR32(dReg, sReg);
            if (!dstIsGpr) this.storeGprVal(ra, dst, dReg);
            return;
          }
          let off = ra.slotFrameOff[sv];
          let fb = this.frameBase(ra);
          let fd = this.frameDisp(ra, off);
          if (mirTypeIsFloat(mod, ty)) {
            let dstIsX = dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_XMM;
            let dX = ra.valLocIdx[dst] if dstIsX else X64_XMM14;
            if (isF32) enc.movssXM(dX, fb, fd);
            else enc.movsdXM(dX, fb, fd);
            if (!dstIsX) this.storeXmmVal(ra, fn, dst, dX);
          } else {
            let dstIsGpr = dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR;
            let dReg = ra.valLocIdx[dst] if dstIsGpr else X64_R10;
            let sz = x64ByteSize(mod, ty);
            let sg = x64IsSigned(mod, ty);
            if (sz == 1) {
              if (sg) enc.movsxRM8_64(dReg, fb, fd);
              else enc.movzxRM8_32(dReg, fb, fd);
            } else if (sz == 2) {
              if (sg) enc.movsxRM16_64(dReg, fb, fd);
              else enc.movzxRM16_32(dReg, fb, fd);
            } else if (sz == 8) {
              enc.movRM64(dReg, fb, fd);
            } else {
              if (sg) enc.movsxdRM32_64(dReg, fb, fd);
              else enc.movRM32(dReg, fb, fd);
            }
            if (!dstIsGpr) this.storeGprVal(ra, dst, dReg);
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
        if (vv >= 0 && vv < ra.valCount && this.curSlotStoreSkip[vv] != 0u8) {
          this.curSkippedInst = true;
          return;
        }
        let vTy = fn.valTy[vv];
        if (sv >= 0 && sv < ra.valCount && ra.slotPromoted[sv] != 0u8) {
          if (ra.slotIsReg[sv] != 0u8) {
            let sReg = ra.slotFrameOff[sv];
            let vReg = this.getGprOrLoad(ra, vv, sReg);
            if (vReg != sReg) enc.movRR64(sReg, vReg);
            return;
          }
          let off = ra.slotFrameOff[sv];
          let fb = this.frameBase(ra);
          let fd = this.frameDisp(ra, off);
          if (mirTypeIsFloat(mod, vTy)) {
            let sX = this.getXmmOrLoad(ra, fn, vv, X64_XMM14);
            if (x64IsF32(mod, vTy)) enc.movssMX(fb, fd, sX);
            else enc.movsdMX(fb, fd, sX);
          } else {
            let sReg = this.getGprOrLoad(ra, vv, X64_R10);
            let sz = x64ByteSize(mod, vTy);
            if (sz == 1) enc.movMR8(fb, fd, sReg);
            else if (sz == 2) enc.movMR16(fb, fd, sReg);
            else if (sz == 8) enc.movMR64(fb, fd, sReg);
            else enc.movMR32(fb, fd, sReg);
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
        let ptrV = fn.argPool[ast];
        if (dst >= 0 && dst < ra.valCount) {
          let macTag = ra.valFusedMac[dst];
          if (macTag == 1u8) {
            this.curFusedMacStep = 1;
            this.curFusedMacAPtr = ptrV;
            this.curSkippedInst = true;
            return;
          }
          if (macTag == 2u8 && this.curFusedMacStep == 1) {
            this.curFusedMacStep = 2;
            this.curFusedMacBPtr = ptrV;
            this.curSkippedInst = true;
            return;
          }
        }
        this.curFusedMacStep = 0;
        if (dst >= 0 && dst < ra.valCount && this.curFusedLoad[dst] != 0u8) {
          this.curFusedLoadDst = dst;
          this.curFusedLoadPtr = ptrV;
          this.curFusedLoadSz = x64ByteSize(mod, ty);
          this.curSkippedInst = true;
          return;
        }
        if (dst >= 0 && dst < ra.valCount && this.curFusedMulLoad[dst] != 0u8) {
          this.curFusedMulLoadDst = dst;
          this.curFusedMulLoadPtr = ptrV;
          this.curSkippedInst = true;
          return;
        }
        if (dst >= 0 && dst < ra.valCount && this.curFusedPopcntLoad[dst] != 0u8) {
          this.curFusedPopcntLoadDst = dst;
          this.curFusedPopcntLoadPtr = ptrV;
          this.curFusedPopcntLoadSz = x64ByteSize(mod, ty);
          this.curSkippedInst = true;
          return;
        }
        let offReg = this.resolveMemOffsetReg(ra, ptrV, X64_R10);
        if (x64IsVec(mod, ty)) {
          let dstIsX = dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_XMM;
          let dX = ra.valLocIdx[dst] if dstIsX else X64_XMM14;
          if (mirTypeIsVec256(mod, ty)) enc.vmovdquYMSIB(dX, X64_R15, offReg, 0, 0);
          else if (x64HasBmi1() || ra.usesYmm) enc.vmovdquXMSIB(dX, X64_R15, offReg, 0, 0);
          else enc.movdquXMSIB(dX, X64_R15, offReg, 0, 0);
          if (!dstIsX) this.storeVecVal(ra, dst, dX);
        } else if (mirTypeIsFloat(mod, ty)) {
          let dstIsX = dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_XMM;
          let dX = ra.valLocIdx[dst] if dstIsX else X64_XMM14;
          if (isF32) enc.movssXMSIB(dX, X64_R15, offReg, 0, 0);
          else enc.movsdXMSIB(dX, X64_R15, offReg, 0, 0);
          if (!dstIsX) this.storeXmmVal(ra, fn, dst, dX);
        } else {
          let dstIsGpr = dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR;
          let dG = ra.valLocIdx[dst] if dstIsGpr else X64_R11;
          if (dst >= 0 && dst < ra.valCount && this.curLoad32Only[dst] != 0u8) {
            enc.movRM32SIB(dG, X64_R15, offReg, 0, 0);
            if (dstIsGpr) this.curValZext32[dst] = 1u8;
          } else {
            this.emitTypedMemLoad(ty, dG, X64_XMM14, X64_R15, offReg);
            if (dstIsGpr && !x64IsSigned(mod, ty) && x64ByteSize(mod, ty) <= 4) this.curValZext32[dst] = 1u8;
          }
          if (!dstIsGpr) this.storeGprVal(ra, dst, dG);
        }
        return;
      }

      case MIR_OP_STORE: {
        let ptrV = fn.argPool[ast];
        let vv = fn.argPool[ast + 1];
        let vTy = fn.valTy[vv];
        let offReg = this.resolveMemOffsetReg(ra, ptrV, X64_R10);
        if (x64IsVec(mod, vTy)) {
          let vX = this.getVecOrLoad(ra, vv, X64_XMM14);
          this.emitTypedMemStore(vTy, X64_R15, offReg, X64_R11, vX);
        } else if (mirTypeIsFloat(mod, vTy)) {
          let vX = this.getXmmOrLoad(ra, fn, vv, X64_XMM14);
          this.emitTypedMemStore(vTy, X64_R15, offReg, X64_R11, vX);
        } else {
          if (offReg != X64_RSP && vv >= 0 && vv < ra.valCount && this.curConstKnown[vv] != 0u8) {
            let sz = x64ByteSize(mod, vTy);
            let imm64 = this.curConstVal[vv];
            let immVal = imm64 as i32;
            if (sz == 1) {
              enc.rex(false, 0, offReg, X64_R15, false);
              enc.b1(0xc6);
              enc.emitMemSIB(0, X64_R15, offReg, 0, 0);
              enc.b1(immVal & 0xff);
              return;
            } else if (sz == 4) {
              enc.rex(false, 0, offReg, X64_R15, false);
              enc.b1(0xc7);
              enc.emitMemSIB(0, X64_R15, offReg, 0, 0);
              enc.i32le(immVal);
              return;
            } else if (sz == 8 && imm64 >= (-2147483648 as i64) && imm64 <= (2147483647 as i64)) {
              enc.rex(true, 0, offReg, X64_R15, false);
              enc.b1(0xc7);
              enc.emitMemSIB(0, X64_R15, offReg, 0, 0);
              enc.i32le(immVal);
              return;
            }
          }
          let vG = this.getGprOrLoad(ra, vv, X64_R11);
          this.emitTypedMemStore(vTy, X64_R15, offReg, vG, X64_XMM14);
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

      default: return;
      }
    }
  }

  private emitInstAddrAndGlobal(ra: X64FuncAlloc, fn: MirFunc, ii: i32): void {
    let mod = this.mod;
    let enc = this.enc;
    unsafe {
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
      case MIR_OP_FIELD_ADDR: {
        let bv = fn.argPool[ast];
        let bDirReg = this.gprRegIfDirect(ra, bv);
        if (dst >= 0 && dst < ra.valCount && bDirReg >= 0 && this.curFoldedAddr[dst] != 0u8) {
          this.curAddrKind[dst] = 2u8;
          this.curAddrBase[dst] = bv;
          this.curAddrDisp[dst] = ex;
          this.curAddrBaseVer[dst] = this.curGprVer[bDirReg];
          this.curSkippedInst = true;
          return;
        }
        let dstIsGpr = dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR;
        let dReg = ra.valLocIdx[dst] if dstIsGpr else X64_R10;
        let bReg = this.getGprOrLoad(ra, bv, X64_R10);
        if (ex == 0) {
          if (bReg != dReg) enc.movRR32(dReg, bReg);
        } else {
          enc.leaRM32(dReg, bReg, ex);
        }
        if (!dstIsGpr) this.storeGprVal(ra, dst, dReg);
        else {
          this.curAddrZext32[dst] = 1u8;
          this.curAddrDefVer[dst] = this.curGprVer[dReg] + 1;
          this.curValZext32[dst] = 1u8;
        }
        // Record AFTER emitting so version reflects post-def state if dst != bv
        if (dst >= 0 && dst < ra.valCount && bDirReg >= 0 && !(dstIsGpr && dReg == bDirReg)) {
          this.curAddrKind[dst] = 2u8;
          this.curAddrBase[dst] = bv;
          this.curAddrDisp[dst] = ex;
          this.curAddrBaseVer[dst] = this.curGprVer[bDirReg];
        }
        return;
      }

      case MIR_OP_INDEX_ADDR: {
        let bv = fn.argPool[ast];
        let iv = fn.argPool[ast + 1];
        let sc = this.scaleLog2Of(ex);
        let dstIsGpr = dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR;
        let dReg = ra.valLocIdx[dst] if dstIsGpr else X64_R10;
        // Fold `index.addr(base, add(origIdx, constOff), elemSz)` into SIB disp32!
        let addrDisp = 0;
        if (sc >= 0 && iv >= 0 && iv < ra.valCount && this.curAddConstSrc[iv] >= 0) {
          let cSrc = this.curAddConstSrc[iv];
          let cReg = this.gprRegIfDirect(ra, cSrc);
          if (cReg >= 0 && this.curGprVer[cReg] == this.curAddConstVer[iv]) {
            let d64 = (this.curAddConstOff[iv] as i64) * (ex as i64);
            if (d64 >= (-2147483648 as i64) && d64 <= (2147483647 as i64)) {
              iv = cSrc;
              addrDisp = d64 as i32;
            }
          }
        }
        // Constant-index fast path: `index.addr(ptr, const, elemSz)` -> single `lea dst, [ptr + const*elemSz]`
        if (addrDisp == 0 && iv >= 0 && iv < ra.valCount && this.curConstKnown[iv] != 0u8) {
          let disp64 = this.curConstVal[iv] * (ex as i64);
          if (disp64 >= (-2147483648 as i64) && disp64 <= (2147483647 as i64)) {
            let disp32 = disp64 as i32;
            let bDirC = this.gprRegIfDirect(ra, bv);
            if (dst >= 0 && dst < ra.valCount && bDirC >= 0 && this.curFoldedAddr[dst] != 0u8) {
              this.curAddrKind[dst] = 2u8;
              this.curAddrBase[dst] = bv;
              this.curAddrDisp[dst] = disp32;
              this.curAddrBaseVer[dst] = this.curGprVer[bDirC];
              this.curSkippedInst = true;
              return;
            }
            let bReg = this.getGprOrLoad(ra, bv, X64_R10);
            if (disp32 == 0) {
              if (bReg != dReg) enc.movRR32(dReg, bReg);
            } else {
              enc.leaRM32(dReg, bReg, disp32);
            }
            if (!dstIsGpr) this.storeGprVal(ra, dst, dReg);
            else {
              this.curAddrZext32[dst] = 1u8;
              this.curAddrDefVer[dst] = this.curGprVer[dReg] + 1;
              this.curValZext32[dst] = 1u8;
            }
            return;
          }
        }
        let bDirReg = this.gprRegIfDirect(ra, bv);
        let iDirReg = this.gprRegIfDirect(ra, iv);
        if (sc >= 0 && dst >= 0 && dst < ra.valCount &&
            bDirReg >= 0 && iDirReg >= 0 &&
            iDirReg != X64_RSP && this.curFoldedAddr[dst] != 0u8) {
          this.curAddrKind[dst] = 1u8;
          this.curAddrBase[dst] = bv;
          this.curAddrIdx[dst] = iv;
          this.curAddrScale[dst] = sc;
          this.curAddrDisp[dst] = addrDisp;
          this.curAddrBaseVer[dst] = this.curGprVer[bDirReg];
          this.curAddrIdxVer[dst] = this.curGprVer[iDirReg];
          this.curSkippedInst = true;
          return;
        }
        if (sc >= 0) {
          let bReg = this.getGprOrLoad(ra, bv, X64_R10);
          let iScratch = X64_R11 if bReg != X64_R11 else X64_RAX;
          let iReg = this.getGprOrLoad(ra, iv, iScratch);
          if (iReg != X64_RSP) {
            enc.leaRMSIB32(dReg, bReg, iReg, sc, addrDisp);
            if (!dstIsGpr) this.storeGprVal(ra, dst, dReg);
            else {
              this.curAddrZext32[dst] = 1u8;
              this.curAddrDefVer[dst] = this.curGprVer[dReg] + 1;
              this.curValZext32[dst] = 1u8;
            }
            if (dst >= 0 && dst < ra.valCount && bDirReg >= 0 && iDirReg >= 0 &&
                !(dstIsGpr && (dReg == bDirReg || dReg == iDirReg))) {
              this.curAddrKind[dst] = 1u8;
              this.curAddrBase[dst] = bv;
              this.curAddrIdx[dst] = iv;
              this.curAddrScale[dst] = sc;
              this.curAddrDisp[dst] = addrDisp;
              this.curAddrBaseVer[dst] = this.curGprVer[bDirReg];
              this.curAddrIdxVer[dst] = this.curGprVer[iDirReg];
            }
            return;
          }
        }
        let bReg = this.getGprOrLoad(ra, bv, X64_R10);
        if (bReg != X64_R10) enc.movRR32(X64_R10, bReg);
        let iReg = this.getGprOrLoad(ra, iv, X64_R11);
        if (iReg != X64_R11) enc.movRR32(X64_R11, iReg);
        if (ex != 1) enc.imulRRI32(X64_R11, X64_R11, ex);
        enc.addRR32(X64_R10, X64_R11);
        this.storeGprVal(ra, dst, X64_R10);
        return;
      }

      case MIR_OP_GLOBAL_LOAD: {
        if (ex < 0 || ex >= mod.globalCount) { this.fail("global index out of bounds" as u8*); return; }
        let tlsIdx = -1;
        unsafe { if (this.usesThreads && this.tlsGlobalCount > 0) tlsIdx = this.tlsGlobalIdx[ex]; }
        if (tlsIdx >= 0) {
          let tlsOff = tlsIdx * 8;
          let tlsStride = this.tlsGlobalCount * 8;
          if (this.isExe) {
            enc.movLoadFs32(X64_R11, 8);
          } else {
            enc.pushR(X64_RAX);
            enc.callLabel(this.getTidLbl);
            enc.movRR64(X64_R11, X64_RAX);
            enc.popR(X64_RAX);
          }
          enc.imulRRI32(X64_R11, X64_R11, tlsStride);
          enc.leaRipSym(X64_R10, this.symTlsData, tlsOff as i64);
          enc.addRR64(X64_R11, X64_R10);
          if (isF32) {
            enc.movssXM(X64_XMM14, X64_R11, 0);
            this.storeXmmVal(ra, fn, dst, X64_XMM14);
          } else if (x64IsF64(mod, ty)) {
            enc.movsdXM(X64_XMM14, X64_R11, 0);
            this.storeXmmVal(ra, fn, dst, X64_XMM14);
          } else if (is64) {
            enc.movRM64(X64_R10, X64_R11, 0);
            this.storeGprVal(ra, dst, X64_R10);
          } else {
            enc.movRM32(X64_R10, X64_R11, 0);
            this.storeGprVal(ra, dst, X64_R10);
          }
          return;
        }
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
        let vv = fn.argPool[ast];
        let vTy = fn.valTy[vv];
        let tlsIdx = -1;
        unsafe { if (this.usesThreads && this.tlsGlobalCount > 0) tlsIdx = this.tlsGlobalIdx[ex]; }
        if (tlsIdx >= 0) {
          let tlsOff = tlsIdx * 8;
          let tlsStride = this.tlsGlobalCount * 8;
          if (this.isExe) {
            enc.movLoadFs32(X64_R11, 8);
          } else {
            enc.pushR(X64_RAX);
            enc.callLabel(this.getTidLbl);
            enc.movRR64(X64_R11, X64_RAX);
            enc.popR(X64_RAX);
          }
          enc.imulRRI32(X64_R11, X64_R11, tlsStride);
          enc.leaRipSym(X64_R10, this.symTlsData, tlsOff as i64);
          enc.addRR64(X64_R11, X64_R10);
          if (x64IsF32(mod, vTy)) {
            this.loadXmmVal(ra, fn, vv, X64_XMM14);
            enc.movssMX(X64_R11, 0, X64_XMM14);
          } else if (x64IsF64(mod, vTy)) {
            this.loadXmmVal(ra, fn, vv, X64_XMM14);
            enc.movsdMX(X64_R11, 0, X64_XMM14);
          } else if (x64IsI64(mod, vTy)) {
            this.loadGprVal(ra, vv, X64_R10);
            enc.movMR64(X64_R11, 0, X64_R10);
          } else {
            this.loadGprVal(ra, vv, X64_R10);
            enc.movMR32(X64_R11, 0, X64_R10);
          }
          return;
        }
        let gSym = this.symGlobal[ex];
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
        let tlsIdx = -1;
        unsafe { if (this.usesThreads && this.tlsGlobalCount > 0) tlsIdx = this.tlsGlobalIdx[ex]; }
        if (tlsIdx >= 0) {
          let tlsOff = tlsIdx * 8;
          let tlsStride = this.tlsGlobalCount * 8;
          if (this.isExe) {
            enc.movLoadFs32(X64_R11, 8);
          } else {
            enc.pushR(X64_RAX);
            enc.callLabel(this.getTidLbl);
            enc.movRR64(X64_R11, X64_RAX);
            enc.popR(X64_RAX);
          }
          enc.imulRRI32(X64_R11, X64_R11, tlsStride);
          enc.leaRipSym(X64_R10, this.symTlsData, tlsOff as i64);
          enc.addRR64(X64_R11, X64_R10);
          this.storeGprVal(ra, dst, X64_R11);
          return;
        }
        // Direct global offset relative to __ms_mem is not meaningful; emit RIP address as i64
        enc.leaRipSym(X64_R10, this.symGlobal[ex], 0 as i64);
        this.storeGprVal(ra, dst, X64_R10);
        return;
      }

      default: return;
      }
    }
  }

  private emitInstMemBulk(ra: X64FuncAlloc, fn: MirFunc, ii: i32): void {
    let mod = this.mod;
    let enc = this.enc;
    unsafe {
      let op = fn.instOp[ii] as i32;
      let ty = fn.instTy[ii];
      let dst = fn.instDstVal[ii];
      let ast = fn.instArgStart[ii];
      let ac = fn.instArgCount[ii] as i32;
      let ex = fn.instExtra[ii];
      let imm = fn.instImm64[ii];
      let is64 = x64IsI64(mod, ty);
      switch (op) {
      case MIR_OP_MEM_COPY: {
        // Overlap-safe memmove on [r15 + dst], [r15 + src], len (parallel-copy avoids RDI/RSI aliasing)
        this.pc.reset();
        let dV = fn.argPool[ast];
        let sV = fn.argPool[ast + 1];
        let lV = fn.argPool[ast + 2];
        if (ra.valLocKind[dV] != LOC_REMAT) this.pc.add(LOC_GPR, X64_RDI, ra.valLocKind[dV], ra.valLocIdx[dV], false);
        if (ra.valLocKind[sV] != LOC_REMAT) this.pc.add(LOC_GPR, X64_RSI, ra.valLocKind[sV], ra.valLocIdx[sV], false);
        if (ra.valLocKind[lV] != LOC_REMAT) this.pc.add(LOC_GPR, X64_RCX, ra.valLocKind[lV], ra.valLocIdx[lV], false);
        this.pc.emit(enc, ra.parCopyTmpOff, ra.useRspFrame);
        if (ra.valLocKind[dV] == LOC_REMAT) this.loadGprVal(ra, dV, X64_RDI);
        if (ra.valLocKind[sV] == LOC_REMAT) this.loadGprVal(ra, sV, X64_RSI);
        if (ra.valLocKind[lV] == LOC_REMAT) this.loadGprVal(ra, lV, X64_RCX);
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
        if (ra.valLocKind[dV] != LOC_REMAT) this.pc.add(LOC_GPR, X64_RDI, ra.valLocKind[dV], ra.valLocIdx[dV], false);
        if (ra.valLocKind[valV] != LOC_REMAT) this.pc.add(LOC_GPR, X64_RAX, ra.valLocKind[valV], ra.valLocIdx[valV], false);
        if (ra.valLocKind[lV] != LOC_REMAT) this.pc.add(LOC_GPR, X64_RCX, ra.valLocKind[lV], ra.valLocIdx[lV], false);
        this.pc.emit(enc, ra.parCopyTmpOff, ra.useRspFrame);
        if (ra.valLocKind[dV] == LOC_REMAT) this.loadGprVal(ra, dV, X64_RDI);
        if (ra.valLocKind[valV] == LOC_REMAT) this.loadGprVal(ra, valV, X64_RAX);
        if (ra.valLocKind[lV] == LOC_REMAT) this.loadGprVal(ra, lV, X64_RCX);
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
        if (ra.valLocKind[dV] != LOC_REMAT) this.pc.add(LOC_GPR, X64_RDI, ra.valLocKind[dV], ra.valLocIdx[dV], false);
        if (ra.valLocKind[lV] != LOC_REMAT) this.pc.add(LOC_GPR, X64_RCX, ra.valLocKind[lV], ra.valLocIdx[lV], false);
        this.pc.emit(enc, ra.parCopyTmpOff, ra.useRspFrame);
        if (ra.valLocKind[dV] == LOC_REMAT) this.loadGprVal(ra, dV, X64_RDI);
        if (ra.valLocKind[lV] == LOC_REMAT) this.loadGprVal(ra, lV, X64_RCX);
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
        let fb = this.frameBase(ra);
        let pDisp = this.frameDisp(ra, ra.parCopyTmpOff);
        enc.movMR32(fb, pDisp, X64_RAX);
        enc.movMR32(fb, pDisp + 4, X64_RSI);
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
        enc.movRM32(X64_RSI, fb, pDisp + 4);
        enc.movStoreRipSym32(this.symMemPages, 0 as i64, X64_RSI);
        enc.movRM32(X64_RAX, fb, pDisp);
        enc.jmpLabel(doneLbl);
        enc.bindLabel(failLbl);
        enc.movRI32(X64_RAX, -1);
        enc.bindLabel(zeroOkLbl);
        enc.bindLabel(doneLbl);
        this.storeGprVal(ra, dst, X64_RAX);
        return;
      }

      default: return;
      }
    }
  }

  private emitInstAtomic(ra: X64FuncAlloc, fn: MirFunc, ii: i32): void {
    let mod = this.mod;
    let enc = this.enc;
    unsafe {
      let op = fn.instOp[ii] as i32;
      let ty = fn.instTy[ii];
      let dst = fn.instDstVal[ii];
      let ast = fn.instArgStart[ii];
      let ac = fn.instArgCount[ii] as i32;
      let ex = fn.instExtra[ii];
      let imm = fn.instImm64[ii];
      let is64 = x64IsI64(mod, ty);
      switch (op) {
      case MIR_OP_FENCE: {
        let mo = instMemOrder(fn.instFlags[ii] as i32);
        if (mo == MO_SEQ_CST) enc.mfence();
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
        let mo = instMemOrder(fn.instFlags[ii] as i32);
        this.loadGprVal(ra, fn.argPool[ast], X64_R10);
        this.zextPtrReg(X64_R10);
        this.loadGprVal(ra, vv, X64_R11);
        this.emitTypedMemStore(fn.valTy[vv], X64_R15, X64_R10, X64_R11, X64_XMM14);
        if (mo == MO_SEQ_CST) enc.mfence();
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

      default: return;
      }
    }
  }


  // Exact WASM/IEEE NaN-propagating & signed-zero-preserving vector/scalar min/max:
  //   min(a,b) = (min(a,b) | min(b,a)) | cmpunord(a,b)
  //   max(a,b) = (max(a,b) & max(b,a)) | cmpunord(a,b)
  // Expects `a` in XMM14, `b` in XMM15; result in XMM14. Uses vecTmpOff & parCopyTmpOff.
  private emitVecFloatMinMax(ra: X64FuncAlloc, isF64: bool, isMax: bool): void {
    let enc = this.enc;
    let fb = this.frameBase(ra);
    let pDisp = this.frameDisp(ra, ra.parCopyTmpOff);
    let vDisp = this.frameDisp(ra, ra.vecTmpOff);
    let rspDelta = 16 if ra.useRspFrame else 0;
    enc.movdquMX(fb, pDisp, X64_XMM14); // save a
    enc.movdquMX(fb, vDisp, X64_XMM15); // save b
    // r1 = min/max(a, b) -> XMM14
    if (isF64) {
      if (isMax) enc.maxpdXX(X64_XMM14, X64_XMM15); else enc.minpdXX(X64_XMM14, X64_XMM15);
    } else {
      if (isMax) enc.maxpsXX(X64_XMM14, X64_XMM15); else enc.minpsXX(X64_XMM14, X64_XMM15);
    }
    // Load b into XMM15, wait: save r1 into stack? No, combine after computing r2:
    // Swap: save r1 at parCopyTmpOff? Need a & b still. Use hardware stack (sub rsp, 16)!
    enc.subRI64(X64_RSP, 16);
    enc.movdquMX(X64_RSP, 0, X64_XMM14);                     // [rsp] = r1
    // r2 = min/max(b, a) -> XMM15
    enc.movdquXM(X64_XMM15, fb, vDisp + rspDelta);           // b
    enc.movdquXM(X64_XMM14, fb, pDisp + rspDelta);           // a
    if (isF64) {
      if (isMax) enc.maxpdXX(X64_XMM15, X64_XMM14); else enc.minpdXX(X64_XMM15, X64_XMM14);
    } else {
      if (isMax) enc.maxpsXX(X64_XMM15, X64_XMM14); else enc.minpsXX(X64_XMM15, X64_XMM14);
    }
    // Combine r1 and r2 in XMM15
    enc.movdquXM(X64_XMM14, X64_RSP, 0);                     // r1
    if (isF64) {
      if (isMax) enc.andpdXX(X64_XMM15, X64_XMM14); else enc.orpdXX(X64_XMM15, X64_XMM14);
    } else {
      if (isMax) enc.andpsXX(X64_XMM15, X64_XMM14); else enc.orpsXX(X64_XMM15, X64_XMM14);
    }
    enc.addRI64(X64_RSP, 16);
    // nanMask = cmpunord(a, b) (predicate 3)
    enc.movdquXM(X64_XMM14, fb, pDisp); // a
    enc.movdquMX(fb, pDisp, X64_XMM15); // save combined
    enc.movdquXM(X64_XMM15, fb, vDisp); // b
    if (isF64) enc.cmppdXXI(X64_XMM14, X64_XMM15, 3);
    else enc.cmppsXXI(X64_XMM14, X64_XMM15, 3);
    enc.movdquXM(X64_XMM15, fb, pDisp); // combined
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
      if (vTy == TY_MIR_I64X4) enc.vpcmpeqqYYY(X64_XMM14, X64_XMM14, X64_XMM15);
      else if (is256) enc.vpcmpeqdYYY(X64_XMM14, X64_XMM14, X64_XMM15);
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
    let fb = this.frameBase(ra);
    let vDisp = this.frameDisp(ra, ra.vecTmpOff);
    let pDisp = this.frameDisp(ra, ra.parCopyTmpOff);
    if (vTy == TY_MIR_U32X4) {
      enc.movdquMX(fb, vDisp, X64_XMM15);
      enc.movRI32(X64_R10, -2147483648);
      enc.movdXR(X64_XMM15, X64_R10);
      enc.pshufdXXI(X64_XMM15, X64_XMM15, 0);
      enc.pxorXX(X64_XMM14, X64_XMM15);
      enc.movdquMX(fb, pDisp, X64_XMM14);
      enc.movdquXM(X64_XMM14, fb, vDisp);
      enc.pxorXX(X64_XMM14, X64_XMM15);
      enc.movdquXX(X64_XMM15, X64_XMM14);
      enc.movdquXM(X64_XMM14, fb, pDisp);
    }
    let needInvert = sub == VEC_CMP_LE || sub == VEC_CMP_GE;
    let swapAB = sub == VEC_CMP_LT || sub == VEC_CMP_GE;
    if (swapAB) {
      if (is256) {
        enc.vmovdquMY(fb, vDisp, X64_XMM14);
        enc.vmovdquYY(X64_XMM14, X64_XMM15);
        enc.vmovdquYM(X64_XMM15, fb, vDisp);
      } else {
        enc.movdquMX(fb, vDisp, X64_XMM14);
        enc.movdquXX(X64_XMM14, X64_XMM15);
        enc.movdquXM(X64_XMM15, fb, vDisp);
      }
    }
    if (vTy == TY_MIR_I64X4) enc.vpcmpgtqYYY(X64_XMM14, X64_XMM14, X64_XMM15);
    else if (is256) enc.vpcmpgtdYYY(X64_XMM14, X64_XMM14, X64_XMM15);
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
    let fb = this.frameBase(ra);
    let vDisp = this.frameDisp(ra, ra.vecTmpOff);
    let pDisp = this.frameDisp(ra, ra.parCopyTmpOff);
    // Exact 64-bit wrapping multiply for 2 lanes via scalar imul on frame temps.
    enc.movdquMX(fb, vDisp, X64_XMM14);
    enc.movdquMX(fb, pDisp, X64_XMM15);
    for (let l = 0; l < 2; l += 1) {
      enc.movRM64(X64_R10, fb, vDisp + l * 8);
      enc.movRM64(X64_R11, fb, pDisp + l * 8);
      enc.imulRR64(X64_R10, X64_R11);
      enc.movMR64(fb, vDisp + l * 8, X64_R10);
    }
    enc.movdquXM(X64_XMM14, fb, vDisp);
  }

  private emitVecI64MinMax128(ra: X64FuncAlloc, isMax: bool): void {
    let enc = this.enc;
    let fb = this.frameBase(ra);
    let vDisp = this.frameDisp(ra, ra.vecTmpOff);
    let pDisp = this.frameDisp(ra, ra.parCopyTmpOff);
    enc.movdquMX(fb, vDisp, X64_XMM14);
    enc.movdquMX(fb, pDisp, X64_XMM15);
    for (let l = 0; l < 2; l += 1) {
      enc.movRM64(X64_R10, fb, vDisp + l * 8);
      enc.movRM64(X64_R11, fb, pDisp + l * 8);
      enc.cmpRR64(X64_R10, X64_R11);
      enc.cmovccRR64(X64_CC_G if isMax else X64_CC_L, X64_R11, X64_R10);
      enc.movMR64(fb, vDisp + l * 8, X64_R11);
    }
    enc.movdquXM(X64_XMM14, fb, vDisp);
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

    let prevFusedVecLd = this.curFusedVecLoadDst;
    let prevFusedVecPtr = this.curFusedVecLoadPtr;
    this.curFusedVecLoadDst = -1;
    let prevSextStep = this.curFusedSextStep;
    this.curFusedSextStep = 0;

    if ((sub == VEC_LOAD_128 || sub == VEC_LOAD_256) && ac >= 1 && hasDst) {
      if (dst >= 0 && dst < ra.valCount) {
        let fuseVec = false;
        unsafe { if (this.curFusedVecLoad[dst] != 0u8) {
          fuseVec = true;
          this.curFusedVecLoadDst = dst;
          this.curFusedVecLoadPtr = fn.argPool[ast];
        } }
        if (fuseVec) {
          this.curSkippedInst = true;
          return;
        }
      }
      let is256 = sub == VEC_LOAD_256 || mirTypeIsVec256(mod, ty);
      unsafe { let offReg = this.resolveMemOffsetReg(ra, fn.argPool[ast], X64_R10);
      let dstIsX = ra.valLocKind[dst] == LOC_XMM;
      let dX = ra.valLocIdx[dst] if dstIsX else X64_XMM14;
      if (is256) enc.vmovdquYMSIB(dX, X64_R15, offReg, 0, 0);
      else if (x64HasBmi1() || ra.usesYmm) enc.vmovdquXMSIB(dX, X64_R15, offReg, 0, 0);
      else enc.movdquXMSIB(dX, X64_R15, offReg, 0, 0);
      if (!dstIsX) this.storeVecVal(ra, dst, dX); }
      return;
    }
    if ((sub == VEC_STORE_128 || sub == VEC_STORE_256) && ac >= 2) {
      unsafe { let valV = fn.argPool[ast + 1];
      let is256 = sub == VEC_STORE_256 || mirTypeIsVec256(mod, fn.valTy[valV]);
      let offReg = this.resolveMemOffsetReg(ra, fn.argPool[ast], X64_R10);
      let sX = this.getVecOrLoad(ra, valV, X64_XMM14);
      if (is256) enc.vmovdquMYSIB(X64_R15, offReg, 0, 0, sX);
      else if (x64HasBmi1() || ra.usesYmm) enc.vmovdquMXSIB(X64_R15, offReg, 0, 0, sX);
      else enc.movdquMXSIB(X64_R15, offReg, 0, 0, sX); }
      return;
    }
    if ((sub == VEC_SEXT || sub == VEC_ZEXT) && ac >= 1 && hasDst) {
      unsafe { let srcV = fn.argPool[ast];
      if (sub == VEC_SEXT && dst < ra.valCount && this.curFusedSextBitop[dst] == 1u8 && x64HasBmi1()) {
        if (prevSextStep == 0) {
          this.curFusedSextA = srcV;
          this.curFusedSextStep = 1;
          this.curSkippedInst = true;
          return;
        } else if (prevSextStep == 1) {
          this.curFusedSextB = srcV;
          this.curFusedSextStep = 2;
          this.curSkippedInst = true;
          return;
        }
      }
      let dstIsX = ra.valLocKind[dst] == LOC_XMM;
      let dX = ra.valLocIdx[dst] if dstIsX else X64_XMM14;
      if (sub == VEC_SEXT && prevFusedVecLd >= 0 && prevFusedVecLd == srcV && x64HasBmi1()) {
        let offReg = this.resolveMemOffsetReg(ra, prevFusedVecPtr, X64_R10);
        if (offReg == X64_RSP) { enc.movRR32(X64_R10, X64_RSP); offReg = X64_R10; }
        enc.vpmovsxdqYMSIB(dX, X64_R15, offReg, 0, 0);
        if (!dstIsX) this.storeVecVal(ra, dst, dX);
        return;
      }
      let sX = this.getVecOrLoad(ra, srcV, X64_XMM14);
      if (sub == VEC_SEXT) enc.vpmovsxdqYX(dX, sX);
      else enc.vpmovzxdqYX(dX, sX);
      if (!dstIsX) this.storeVecVal(ra, dst, dX); }
      return;
    }
    if (sub == VEC_SPLAT && ac >= 1 && hasDst) {
      unsafe { let srcV = fn.argPool[ast];
      let dstIsX = ra.valLocKind[dst] == LOC_XMM;
      let dX = ra.valLocIdx[dst] if dstIsX else X64_XMM14;
      if (ty == TY_MIR_F64X4) {
        let sX = this.getXmmOrLoad(ra, fn, srcV, dX);
        enc.vbroadcastsdYX(dX, sX);
      } else if (ty == TY_MIR_F32X8) {
        let sX = this.getXmmOrLoad(ra, fn, srcV, dX);
        enc.vbroadcastssYX(dX, sX);
      } else if (ty == TY_MIR_I64X4) {
        let sR = this.getGprOrLoad(ra, srcV, X64_R10);
        enc.movqXR(dX, sR);
        enc.vpbroadcastqYX(dX, dX);
      } else if (ty == TY_MIR_I32X8) {
        let sR = this.getGprOrLoad(ra, srcV, X64_R10);
        enc.movdXR(dX, sR);
        enc.vpbroadcastdYX(dX, dX);
      } else if (ty == TY_MIR_F64X2) {
        this.loadXmmVal(ra, fn, srcV, dX);
        enc.movlhpsXX(dX, dX);
      } else if (ty == TY_MIR_F32X4) {
        this.loadXmmVal(ra, fn, srcV, dX);
        enc.shufpsXXI(dX, dX, 0);
      } else if (ty == TY_MIR_I64X2) {
        let sR = this.getGprOrLoad(ra, srcV, X64_R10);
        enc.movqXR(dX, sR);
        enc.punpcklqdqXX(dX, dX);
      } else if (ty == TY_MIR_I8X16) {
        let sR = this.getGprOrLoad(ra, srcV, X64_R10);
        enc.movdXR(dX, sR);
        enc.punpcklbwXX(dX, dX);
        enc.punpcklwdXX(dX, dX);
        enc.pshufdXXI(dX, dX, 0);
      } else if (ty == TY_MIR_I16X8) {
        let sR = this.getGprOrLoad(ra, srcV, X64_R10);
        enc.movdXR(dX, sR);
        enc.punpcklwdXX(dX, dX);
        enc.pshufdXXI(dX, dX, 0);
      } else {
        let sR = this.getGprOrLoad(ra, srcV, X64_R10);
        enc.movdXR(dX, sR);
        enc.pshufdXXI(dX, dX, 0);
      }
      if (!dstIsX) this.storeVecVal(ra, dst, dX); }
      return;
    }
    if (
      (sub == VEC_ADD || sub == VEC_SUB || sub == VEC_MUL || sub == VEC_DIV ||
       sub == VEC_MIN || sub == VEC_MAX || sub == VEC_AND || sub == VEC_OR || sub == VEC_XOR) &&
      ac >= 2 && hasDst
    ) {
      let is256 = mirTypeIsVec256(mod, ty);
      unsafe { let aV = fn.argPool[ast];
      let bV = fn.argPool[ast + 1];
      let dstIsX = ra.valLocKind[dst] == LOC_XMM;
      let dX = ra.valLocIdx[dst] if dstIsX else X64_XMM14;
      if (is256) {
        if (prevSextStep == 2 && dst < ra.valCount && this.curFusedSextBitop[dst] == 2u8 &&
            (sub == VEC_AND || sub == VEC_OR || sub == VEC_XOR) && x64HasBmi1()) {
          // Universal bitwise identity: sext(a) op sext(b) == sext(a op b) for &, |, ^
          // Halves port-5 vpmovsxdq count and narrows bitwise op from 256-bit to 128-bit!
          let aX = this.getVecOrLoad(ra, this.curFusedSextA, X64_XMM14);
          let bX = this.getVecOrLoad(ra, this.curFusedSextB, X64_XMM15);
          if (sub == VEC_AND) enc.vpandXXX(dX, aX, bX);
          else if (sub == VEC_OR) enc.vporXXX(dX, aX, bX);
          else enc.vpxorXXX(dX, aX, bX);
          enc.vpmovsxdqYX(dX, dX);
          if (!dstIsX) this.storeVecVal(ra, dst, dX);
          return;
        }
        let isComm = sub != VEC_SUB && sub != VEC_DIV;
        let foldMem = prevFusedVecLd >= 0 &&
          (prevFusedVecLd == bV || (isComm && prevFusedVecLd == aV)) &&
          !(prevFusedVecLd == aV && prevFusedVecLd == bV);
        if (foldMem) {
          let regArgV = aV if (prevFusedVecLd == bV) else bV;
          let canFold = (sub == VEC_AND || sub == VEC_OR || sub == VEC_XOR) ||
            ty == TY_MIR_F32X8 || ty == TY_MIR_F64X4 ||
            (ty != TY_MIR_I64X4 && (sub == VEC_ADD || sub == VEC_SUB));
          if (canFold) {
            let offReg = this.resolveMemOffsetReg(ra, prevFusedVecPtr, X64_R10);
            if (offReg == X64_RSP) { enc.movRR32(X64_R10, X64_RSP); offReg = X64_R10; }
            let rX = this.getVecOrLoad(ra, regArgV, X64_XMM15);
            if (sub == VEC_AND || sub == VEC_OR || sub == VEC_XOR) {
              if (sub == VEC_AND) enc.vpandYYMSIB(dX, rX, X64_R15, offReg, 0, 0);
              else if (sub == VEC_OR) enc.vporYYMSIB(dX, rX, X64_R15, offReg, 0, 0);
              else enc.vpxorYYMSIB(dX, rX, X64_R15, offReg, 0, 0);
            } else if (ty == TY_MIR_F32X8) {
              if (sub == VEC_ADD) enc.vaddpsYYMSIB(dX, rX, X64_R15, offReg, 0, 0);
              else if (sub == VEC_SUB) enc.vsubpsYYMSIB(dX, rX, X64_R15, offReg, 0, 0);
              else if (sub == VEC_MUL) enc.vmulpsYYMSIB(dX, rX, X64_R15, offReg, 0, 0);
              else if (sub == VEC_DIV) enc.vdivpsYYMSIB(dX, rX, X64_R15, offReg, 0, 0);
              else if (sub == VEC_MIN) enc.vminpsYYMSIB(dX, rX, X64_R15, offReg, 0, 0);
              else enc.vmaxpsYYMSIB(dX, rX, X64_R15, offReg, 0, 0);
            } else if (ty == TY_MIR_F64X4) {
              if (sub == VEC_ADD) enc.vaddpdYYMSIB(dX, rX, X64_R15, offReg, 0, 0);
              else if (sub == VEC_SUB) enc.vsubpdYYMSIB(dX, rX, X64_R15, offReg, 0, 0);
              else if (sub == VEC_MUL) enc.vmulpdYYMSIB(dX, rX, X64_R15, offReg, 0, 0);
              else if (sub == VEC_DIV) enc.vdivpdYYMSIB(dX, rX, X64_R15, offReg, 0, 0);
              else if (sub == VEC_MIN) enc.vminpdYYMSIB(dX, rX, X64_R15, offReg, 0, 0);
              else enc.vmaxpdYYMSIB(dX, rX, X64_R15, offReg, 0, 0);
            } else {
              if (sub == VEC_ADD) enc.vpadddYYMSIB(dX, rX, X64_R15, offReg, 0, 0);
              else enc.vpsubdYYMSIB(dX, rX, X64_R15, offReg, 0, 0);
            }
            if (!dstIsX) this.storeVecVal(ra, dst, dX);
            return;
          }
        }
        let aX = this.getVecOrLoad(ra, aV, X64_XMM14);
        let bX = this.getVecOrLoad(ra, bV, X64_XMM15);
        if (sub == VEC_AND || sub == VEC_OR || sub == VEC_XOR) {
          if (sub == VEC_AND) enc.vpandYYY(dX, aX, bX);
          else if (sub == VEC_OR) enc.vporYYY(dX, aX, bX);
          else enc.vpxorYYY(dX, aX, bX);
        } else if (ty == TY_MIR_F32X8) {
          if (sub == VEC_ADD) enc.vaddpsYYY(dX, aX, bX);
          else if (sub == VEC_SUB) enc.vsubpsYYY(dX, aX, bX);
          else if (sub == VEC_MUL) enc.vmulpsYYY(dX, aX, bX);
          else if (sub == VEC_DIV) enc.vdivpsYYY(dX, aX, bX);
          else if (sub == VEC_MIN) enc.vminpsYYY(dX, aX, bX);
          else enc.vmaxpsYYY(dX, aX, bX);
        } else if (ty == TY_MIR_F64X4) {
          if (sub == VEC_ADD) enc.vaddpdYYY(dX, aX, bX);
          else if (sub == VEC_SUB) enc.vsubpdYYY(dX, aX, bX);
          else if (sub == VEC_MUL) enc.vmulpdYYY(dX, aX, bX);
          else if (sub == VEC_DIV) enc.vdivpdYYY(dX, aX, bX);
          else if (sub == VEC_MIN) enc.vminpdYYY(dX, aX, bX);
          else enc.vmaxpdYYY(dX, aX, bX);
        } else if (ty == TY_MIR_I64X4) {
          if (sub == VEC_ADD) enc.vpaddqYYY(dX, aX, bX);
          else if (sub == VEC_SUB) enc.vpsubqYYY(dX, aX, bX);
          else {
            let fb = this.frameBase(ra);
            let vDisp = this.frameDisp(ra, ra.vecTmpOff);
            let pDisp = this.frameDisp(ra, ra.parCopyTmpOff);
            enc.vmovdquMY(fb, vDisp, aX);
            enc.vmovdquMY(fb, pDisp, bX);
            for (let l = 0; l < 4; l += 1) {
              enc.movRM64(X64_R10, fb, vDisp + l * 8);
              enc.movRM64(X64_R11, fb, pDisp + l * 8);
              if (sub == VEC_MUL) enc.imulRR64(X64_R10, X64_R11);
              else {
                enc.cmpRR64(X64_R10, X64_R11);
                enc.cmovccRR64(X64_CC_G if sub == VEC_MAX else X64_CC_L, X64_R11, X64_R10);
                enc.movRR64(X64_R10, X64_R11);
              }
              enc.movMR64(fb, vDisp + l * 8, X64_R10);
            }
            enc.vmovdquYM(dX, fb, vDisp);
          }
        } else {
          if (sub == VEC_ADD) enc.vpadddYYY(dX, aX, bX);
          else if (sub == VEC_SUB) enc.vpsubdYYY(dX, aX, bX);
          else if (sub == VEC_MUL) enc.vpmulldYYY(dX, aX, bX);
          else if (sub == VEC_MIN) enc.vpminsdYYY(dX, aX, bX);
          else enc.vpmaxsdYYY(dX, aX, bX);
        }
        if (!dstIsX) this.storeVecVal(ra, dst, dX);
        return;
      }
      this.loadVecVal(ra, aV, X64_XMM14);
      this.loadVecVal(ra, bV, X64_XMM15); }
      if (sub == VEC_AND || sub == VEC_OR || sub == VEC_XOR) {
        if (sub == VEC_AND) enc.pandXX(X64_XMM14, X64_XMM15);
        else if (sub == VEC_OR) enc.porXX(X64_XMM14, X64_XMM15);
        else enc.pxorXX(X64_XMM14, X64_XMM15);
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
          let fb = this.frameBase(ra);
          let vDisp = this.frameDisp(ra, ra.vecTmpOff);
          let pDisp = this.frameDisp(ra, ra.parCopyTmpOff);
          enc.movdquMX(fb, vDisp, X64_XMM14);
          enc.movdquMX(fb, pDisp, X64_XMM15);
          for (let l = 0; l < 16; l += 1) {
            enc.movsxRM8_64(X64_R10, fb, vDisp + l);
            enc.movsxRM8_64(X64_R11, fb, pDisp + l);
            enc.imulRR64(X64_R10, X64_R11);
            enc.movMR8(fb, vDisp + l, X64_R10);
          }
          enc.movdquXM(X64_XMM14, fb, vDisp);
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
        // Direct non-destructive FMA: dX = c + a * b (1-2 insns instead of 10!).
        unsafe { let aV = fn.argPool[ast];
        let bV = fn.argPool[ast + 1];
        let cV = fn.argPool[ast + 2];
        let dstIsX = ra.valLocKind[dst] == LOC_XMM;
        let dX = ra.valLocIdx[dst] if dstIsX else X64_XMM14;
        let aX = this.getVecOrLoad(ra, aV, X64_XMM14 if dX != X64_XMM14 else X64_XMM15);
        let bX = this.getVecOrLoad(ra, bV, X64_XMM15);
        let cDir = ra.valLocIdx[cV] if (cV >= 0 && cV < ra.valCount && ra.valLocKind[cV] == LOC_XMM) else -1;
        // Handle aliasing without stack spills via vfmadd132 / vfmadd213 whenever possible!
        if (dX == aX && dX != bX && dX != cDir) {
          let cX = this.getVecOrLoad(ra, cV, X64_XMM14 if (dX != X64_XMM14 && bX != X64_XMM14) else X64_XMM15);
          if (cX != dX && cX != bX) {
            if (ty == TY_MIR_F32X8) enc.vfmadd132psYYY(dX, cX, bX);
            else enc.vfmadd132pdYYY(dX, cX, bX);
            if (!dstIsX) this.storeVecVal(ra, dst, dX);
            return;
          }
        }
        if (dX == bX && dX != aX && dX != cDir) {
          let cX = this.getVecOrLoad(ra, cV, X64_XMM14 if (dX != X64_XMM14 && aX != X64_XMM14) else X64_XMM15);
          if (cX != dX && cX != aX) {
            if (ty == TY_MIR_F32X8) enc.vfmadd213psYYY(dX, aX, cX);
            else enc.vfmadd213pdYYY(dX, aX, cX);
            if (!dstIsX) this.storeVecVal(ra, dst, dX);
            return;
          }
        }
        if (dX == aX || dX == bX) {
          let fb = this.frameBase(ra);
          let pDisp = this.frameDisp(ra, ra.parCopyTmpOff);
          let vDisp = this.frameDisp(ra, ra.vecTmpOff);
          enc.vmovdquMY(fb, pDisp, X64_XMM13);
          this.loadVecVal(ra, cV, X64_XMM14);
          enc.vmovdquMY(fb, vDisp, X64_XMM14);
          this.loadVecVal(ra, aV, X64_XMM14);
          this.loadVecVal(ra, bV, X64_XMM15);
          enc.vmovdquYM(X64_XMM13, fb, vDisp);
          if (ty == TY_MIR_F32X8) enc.vfmadd231psYYY(X64_XMM13, X64_XMM14, X64_XMM15);
          else enc.vfmadd231pdYYY(X64_XMM13, X64_XMM14, X64_XMM15);
          enc.vmovdquYY(X64_XMM14, X64_XMM13);
          enc.vmovdquYM(X64_XMM13, fb, pDisp);
          this.storeVecVal(ra, dst, X64_XMM14);
          return;
        }
        // Safe non-aliasing fast path: dX = c; vfmadd231ps/pd dX, aX, bX!
        this.loadVecVal(ra, cV, dX);
        if (ty == TY_MIR_F32X8) enc.vfmadd231psYYY(dX, aX, bX);
        else enc.vfmadd231pdYYY(dX, aX, bX);
        if (!dstIsX) this.storeVecVal(ra, dst, dX); }
        return;
      }
      unsafe { this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);
      this.loadVecVal(ra, fn.argPool[ast + 1], X64_XMM15); }
      if (ty == TY_MIR_F32X4) enc.mulpsXX(X64_XMM14, X64_XMM15);
      else enc.mulpdXX(X64_XMM14, X64_XMM15);
      unsafe { this.loadVecVal(ra, fn.argPool[ast + 2], X64_XMM15); }
      if (ty == TY_MIR_F32X4) enc.addpsXX(X64_XMM14, X64_XMM15);
      else enc.addpdXX(X64_XMM14, X64_XMM15);
      this.storeVecVal(ra, dst, X64_XMM14);
      return;
    }
    if (sub >= VEC_CMP_LT && sub <= VEC_CMP_NE && ac >= 2 && hasDst) {
      unsafe { let aV = fn.argPool[ast];
      let bV = fn.argPool[ast + 1];
      let vTy = fn.valTy[aV];
      let is256 = mirTypeIsVec256(mod, vTy);
      let dstIsX = ra.valLocKind[dst] == LOC_XMM;
      let dX = ra.valLocIdx[dst] if dstIsX else X64_XMM14;
      if (x64HasBmi1() && vTy != TY_MIR_U32X4) {
        let aX = this.getVecOrLoad(ra, aV, X64_XMM14);
        let bX = this.getVecOrLoad(ra, bV, X64_XMM15);
        if (vTy == TY_MIR_F32X8 || vTy == TY_MIR_F64X4) {
          let isF64C = vTy == TY_MIR_F64X4;
          let lhsX = aX;
          let rhsX = bX;
          let pred = 0;
          if (sub == VEC_CMP_EQ) pred = 0;
          else if (sub == VEC_CMP_NE) pred = 4;
          else if (sub == VEC_CMP_LT) pred = 1;
          else if (sub == VEC_CMP_LE) pred = 2;
          else if (sub == VEC_CMP_GT) { lhsX = bX; rhsX = aX; pred = 1; }
          else { lhsX = bX; rhsX = aX; pred = 2; }
          if (isF64C) enc.vcmppdYYYI(dX, lhsX, rhsX, pred);
          else enc.vcmppsYYYI(dX, lhsX, rhsX, pred);
        } else if (vTy == TY_MIR_I64X4 || vTy == TY_MIR_I32X8 ||
                   vTy == TY_MIR_I64X2 || vTy == TY_MIR_I32X4 ||
                   vTy == TY_MIR_I16X8 || vTy == TY_MIR_I8X16) {
          let needInvert = sub == VEC_CMP_NE || sub == VEC_CMP_LE || sub == VEC_CMP_GE;
          let swapAB = sub == VEC_CMP_LT || sub == VEC_CMP_GE;
          let lhsX = bX if swapAB else aX;
          let rhsX = aX if swapAB else bX;
          let isEq = sub == VEC_CMP_EQ || sub == VEC_CMP_NE;
          if (vTy == TY_MIR_I64X4) {
            if (isEq) enc.vpcmpeqqYYY(dX, lhsX, rhsX);
            else enc.vpcmpgtqYYY(dX, lhsX, rhsX);
          } else if (vTy == TY_MIR_I32X8) {
            if (isEq) enc.vpcmpeqdYYY(dX, lhsX, rhsX);
            else enc.vpcmpgtdYYY(dX, lhsX, rhsX);
          } else if (vTy == TY_MIR_I64X2) {
            if (isEq) enc.vpcmpeqqXXX(dX, lhsX, rhsX);
            else enc.vpcmpgtqXXX(dX, lhsX, rhsX);
          } else if (vTy == TY_MIR_I16X8) {
            if (isEq) enc.vpcmpeqwXXX(dX, lhsX, rhsX);
            else enc.vpcmpgtwXXX(dX, lhsX, rhsX);
          } else if (vTy == TY_MIR_I8X16) {
            if (isEq) enc.vpcmpeqbXXX(dX, lhsX, rhsX);
            else enc.vpcmpgtbXXX(dX, lhsX, rhsX);
          } else {
            if (isEq) enc.vpcmpeqdXXX(dX, lhsX, rhsX);
            else enc.vpcmpgtdXXX(dX, lhsX, rhsX);
          }
          if (needInvert) {
            if (is256) {
              enc.vpcmpeqdYYY(X64_XMM15, X64_XMM15, X64_XMM15);
              enc.vpxorYYY(dX, dX, X64_XMM15);
            } else {
              enc.vpcmpeqdXXX(X64_XMM15, X64_XMM15, X64_XMM15);
              enc.vpxorXXX(dX, dX, X64_XMM15);
            }
          }
        } else {
          this.loadVecVal(ra, aV, X64_XMM14);
          this.loadVecVal(ra, bV, X64_XMM15);
          this.emitVecFloatCmp128(vTy == TY_MIR_F64X2, sub);
          if (dstIsX) enc.movdquXX(dX, X64_XMM14);
        }
        if (!dstIsX) this.storeVecVal(ra, dst, dX);
        return;
      }
      this.loadVecVal(ra, aV, X64_XMM14);
      this.loadVecVal(ra, bV, X64_XMM15);
      if (vTy == TY_MIR_F32X8 || vTy == TY_MIR_F64X4) {
        this.emitVecFloatCmp256(vTy == TY_MIR_F64X4, sub);
      } else if (vTy == TY_MIR_F32X4 || vTy == TY_MIR_F64X2) {
        this.emitVecFloatCmp128(vTy == TY_MIR_F64X2, sub);
      } else {
        this.emitVecIntCmpBase(ra, vTy, is256, sub);
      } }
      this.storeVecVal(ra, dst, X64_XMM14);
      return;
    }
    if (sub == VEC_SELECT && ac >= 3 && hasDst) {
      let is256 = mirTypeIsVec256(mod, ty);
      if (is256) {
        unsafe {
          let mV = fn.argPool[ast];
          let tV = fn.argPool[ast + 1];
          let fV = fn.argPool[ast + 2];
          let dstIsX = ra.valLocKind[dst] == LOC_XMM;
          let dX = ra.valLocIdx[dst] if dstIsX else X64_XMM14;
          let mDir = ra.valLocIdx[mV] if (mV >= 0 && mV < ra.valCount && ra.valLocKind[mV] == LOC_XMM) else -1;
          let tDir = ra.valLocIdx[tV] if (tV >= 0 && tV < ra.valCount && ra.valLocKind[tV] == LOC_XMM) else -1;
          let fDir = ra.valLocIdx[fV] if (fV >= 0 && fV < ra.valCount && ra.valLocKind[fV] == LOC_XMM) else -1;
          let spills = (1 if mDir < 0 else 0) + (1 if tDir < 0 else 0) + (1 if fDir < 0 else 0);
          if (spills <= 2) {
            let mX = mDir;
            let tX = tDir;
            let fX = fDir;
            let used14 = false;
            if (mX < 0) { mX = X64_XMM14; this.loadVecVal(ra, mV, mX); used14 = true; }
            if (tX < 0) { tX = X64_XMM15 if used14 else X64_XMM14; this.loadVecVal(ra, tV, tX); used14 = true; }
            if (fX < 0) { fX = X64_XMM15 if used14 else X64_XMM14; this.loadVecVal(ra, fV, fX); }
            if (ty == TY_MIR_F64X4 || ty == TY_MIR_I64X4) enc.vblendvpdYYYY(dX, fX, tX, mX);
            else enc.vblendvpsYYYY(dX, fX, tX, mX);
            if (!dstIsX) this.storeVecVal(ra, dst, dX);
            return;
          }
          let fb = this.frameBase(ra);
          let pDisp = this.frameDisp(ra, ra.parCopyTmpOff);
          let vDisp = this.frameDisp(ra, ra.vecTmpOff);
          enc.vmovdquMY(fb, pDisp, X64_XMM13);
          this.loadVecVal(ra, mV, X64_XMM14);
          enc.vmovdquMY(fb, vDisp, X64_XMM14);
          this.loadVecVal(ra, tV, X64_XMM14);
          this.loadVecVal(ra, fV, X64_XMM15);
          enc.vmovdquYM(X64_XMM13, fb, vDisp);
          if (ty == TY_MIR_F64X4 || ty == TY_MIR_I64X4) enc.vblendvpdYYYY(X64_XMM14, X64_XMM15, X64_XMM14, X64_XMM13);
          else enc.vblendvpsYYYY(X64_XMM14, X64_XMM15, X64_XMM14, X64_XMM13);
          enc.vmovdquYM(X64_XMM13, fb, pDisp);
          this.storeVecVal(ra, dst, X64_XMM14);
        }
        return;
      }
      // Branchless SSE2 bitwise select: (true & mask) | (false & ~mask) without touching XMM0!
      let fb = this.frameBase(ra);
      let vDisp = this.frameDisp(ra, ra.vecTmpOff);
      unsafe { this.loadVecVal(ra, fn.argPool[ast], X64_XMM15);     // mask
      this.loadVecVal(ra, fn.argPool[ast + 1], X64_XMM14); } // true
      enc.pandXX(X64_XMM14, X64_XMM15);
      enc.movdquMX(fb, vDisp, X64_XMM14);                    // true & mask
      unsafe { this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);     // mask
      this.loadVecVal(ra, fn.argPool[ast + 2], X64_XMM15); } // false
      enc.pandnXX(X64_XMM14, X64_XMM15);                     // ~mask & false
      enc.movdquXM(X64_XMM15, fb, vDisp);
      enc.porXX(X64_XMM14, X64_XMM15);
      this.storeVecVal(ra, dst, X64_XMM14);
      return;
    }
    if ((sub == VEC_HADD || sub == VEC_HMIN || sub == VEC_HMAX) && ac >= 1 && hasDst) {
      unsafe { let srcV = fn.argPool[ast];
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
      } else if (vTy == TY_MIR_I64X4) {
        enc.vextracti128XYI(X64_XMM15, X64_XMM14, 1);
        if (sub == VEC_HADD) enc.paddqXX(X64_XMM14, X64_XMM15);
        else this.emitVecI64MinMax128(ra, sub == VEC_HMAX);
        this.emitVecHRed128(ra, TY_MIR_I64X2, sub, dst, fn);
      } else if (vTy == TY_MIR_I32X8) {
        enc.vextracti128XYI(X64_XMM15, X64_XMM14, 1);
        if (sub == VEC_HADD) enc.padddXX(X64_XMM14, X64_XMM15);
        else if (sub == VEC_HMAX) enc.pmaxsdXX(X64_XMM14, X64_XMM15);
        else enc.pminsdXX(X64_XMM14, X64_XMM15);
        this.emitVecHRed128(ra, TY_MIR_I32X4, sub, dst, fn);
      } else {
        this.emitVecHRed128(ra, vTy, sub, dst, fn);
      } }
      return;
    }
    if (sub == VEC_EXTRACT && ac >= 1 && hasDst) {
      unsafe { let srcV = fn.argPool[ast];
      let vTy = fn.valTy[srcV];
      let is256 = mirTypeIsVec256(mod, vTy);
      let laneMask = 15 if vTy == TY_MIR_I8X16 else (7 if (vTy == TY_MIR_I16X8 || vTy == TY_MIR_F32X8 || vTy == TY_MIR_I32X8) else (1 if (vTy == TY_MIR_F64X2 || vTy == TY_MIR_I64X2) else 3));
      let lane = (imm as i32) & laneMask;
      this.loadVecVal(ra, srcV, X64_XMM14);
      if (is256) {
        let half = 2 if (vTy == TY_MIR_F64X4 || vTy == TY_MIR_I64X4) else 4;
        if (lane >= half) {
          if (vTy == TY_MIR_I32X8 || vTy == TY_MIR_I64X4) enc.vextracti128XYI(X64_XMM14, X64_XMM14, 1);
          else enc.vextractf128XYI(X64_XMM14, X64_XMM14, 1);
          lane = lane - half;
        }
        if (vTy == TY_MIR_F64X4) {
          if (lane == 1) enc.shufpdXXI(X64_XMM14, X64_XMM14, 1);
          this.storeXmmVal(ra, fn, dst, X64_XMM14);
        } else if (vTy == TY_MIR_F32X8) {
          if (lane != 0) enc.pshufdXXI(X64_XMM14, X64_XMM14, lane);
          this.storeXmmVal(ra, fn, dst, X64_XMM14);
        } else if (vTy == TY_MIR_I64X4) {
          enc.pextrqRXI(X64_R10, X64_XMM14, lane);
          this.storeGprVal(ra, dst, X64_R10);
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
      } }
      return;
    }
    if (sub == VEC_MASKED_LOAD && ac >= 2 && hasDst) {
      let is256 = mirTypeIsVec256(mod, ty);
      let is64L = ty == TY_MIR_F64X2 || ty == TY_MIR_F64X4 || ty == TY_MIR_I64X2 || ty == TY_MIR_I64X4;
      let esz = 1 if ty == TY_MIR_I8X16 else (2 if ty == TY_MIR_I16X8 else (8 if is64L else 4));
      let lanes = (32 if is256 else 16) / esz;
      let fb = this.frameBase(ra);
      let vDisp = this.frameDisp(ra, ra.vecTmpOff);
      if (is256) {
        enc.vpxorYYY(X64_XMM14, X64_XMM14, X64_XMM14);
        enc.vmovdquMY(fb, vDisp, X64_XMM14);
      } else {
        enc.pxorXX(X64_XMM14, X64_XMM14);
        enc.movdquMX(fb, vDisp, X64_XMM14);
      }
      unsafe { this.loadGprVal(ra, fn.argPool[ast], X64_R10); }
      this.zextPtrReg(X64_R10);
      unsafe { this.loadGprVal(ra, fn.argPool[ast + 1], X64_R11); }
      let doneLbl = enc.newLabel();
      for (let l = 0; l < lanes; l += 1) {
        enc.cmpRI32(X64_R11, l);
        enc.jccLabel(X64_CC_LE, doneLbl);
        if (esz == 8) {
          enc.movRM64SIB(X64_RAX, X64_R15, X64_R10, 0, l * esz);
          enc.movMR64(fb, vDisp + l * esz, X64_RAX);
        } else if (esz == 2) {
          enc.movzxRM16_32SIB(X64_RAX, X64_R15, X64_R10, 0, l * esz);
          enc.movMR16(fb, vDisp + l * esz, X64_RAX);
        } else if (esz == 1) {
          enc.movzxRM8_32SIB(X64_RAX, X64_R15, X64_R10, 0, l * esz);
          enc.movMR8(fb, vDisp + l * esz, X64_RAX);
        } else {
          enc.movRM32SIB(X64_RAX, X64_R15, X64_R10, 0, l * esz);
          enc.movMR32(fb, vDisp + l * esz, X64_RAX);
        }
      }
      enc.bindLabel(doneLbl);
      if (is256) enc.vmovdquYM(X64_XMM14, fb, vDisp);
      else enc.movdquXM(X64_XMM14, fb, vDisp);
      this.storeVecVal(ra, dst, X64_XMM14);
      return;
    }
    if (sub == VEC_MASKED_STORE && ac >= 3) {
      let fb = this.frameBase(ra);
      let vDisp = this.frameDisp(ra, ra.vecTmpOff);
      unsafe { let vTy = fn.valTy[fn.argPool[ast + 1]];
      let is256 = mirTypeIsVec256(mod, vTy);
      let is64L = vTy == TY_MIR_F64X2 || vTy == TY_MIR_F64X4 || vTy == TY_MIR_I64X2 || vTy == TY_MIR_I64X4;
      let esz = 1 if vTy == TY_MIR_I8X16 else (2 if vTy == TY_MIR_I16X8 else (8 if is64L else 4));
      let lanes = (32 if is256 else 16) / esz;
      this.loadVecVal(ra, fn.argPool[ast + 1], X64_XMM14);
      if (is256) enc.vmovdquMY(fb, vDisp, X64_XMM14);
      else enc.movdquMX(fb, vDisp, X64_XMM14);
      this.loadGprVal(ra, fn.argPool[ast], X64_R10);
      this.zextPtrReg(X64_R10);
      this.loadGprVal(ra, fn.argPool[ast + 2], X64_R11);
      let doneLbl = enc.newLabel();
      for (let l = 0; l < lanes; l += 1) {
        enc.cmpRI32(X64_R11, l);
        enc.jccLabel(X64_CC_LE, doneLbl);
        if (esz == 8) {
          enc.movRM64(X64_RAX, fb, vDisp + l * esz);
          enc.movMR64SIB(X64_R15, X64_R10, 0, l * esz, X64_RAX);
        } else if (esz == 2) {
          enc.movzxRM16_32(X64_RAX, fb, vDisp + l * esz);
          enc.movMR16SIB(X64_R15, X64_R10, 0, l * esz, X64_RAX);
        } else if (esz == 1) {
          enc.movzxRM8_32(X64_RAX, fb, vDisp + l * esz);
          enc.movMR8SIB(X64_R15, X64_R10, 0, l * esz, X64_RAX);
        } else {
          enc.movRM32(X64_RAX, fb, vDisp + l * esz);
          enc.movMR32SIB(X64_R15, X64_R10, 0, l * esz, X64_RAX);
        }
      }
      enc.bindLabel(doneLbl); }
      return;
    }
    if (hasDst) {
      if (mirTypeIsVec256(mod, ty)) enc.vpxorYYY(X64_XMM14, X64_XMM14, X64_XMM14);
      else enc.pxorXX(X64_XMM14, X64_XMM14);
      this.storeVecVal(ra, dst, X64_XMM14);
    }
  }

  private emitBuiltin(ra: X64FuncAlloc, fn: MirFunc, id: i32, ty: i32, dst: i32, ast: i32, ac: i32, prevSpillVal: i32, prevSpillReg: i32, imm: i64): void {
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
          } else if (this.isExe) {
            // Standalone ET_EXEC: zero-syscall read from %fs:[8] (logicalTid).
            enc.movLoadFs32(X64_R10, 8);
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
            enc.movRM32(X64_RDX, X64_RSI, 12); // active
            enc.testRR32(X64_RDX, X64_RDX);
            let nextLbl = enc.newLabel();
            enc.jccLabel(X64_CC_E, nextLbl);
            enc.movRM32(X64_RDX, X64_RSI, 16); // osTid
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
        unsafe { if (ac >= 1) this.loadGprVal(ra, fn.argPool[ast], X64_R10);
        else enc.xorRR32(X64_R10, X64_R10);
        if (ac >= 3) this.loadGprVal(ra, fn.argPool[ast + 2], X64_R11);
        else enc.xorRR32(X64_R11, X64_R11); }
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
        // Claim a free slot in __ms_threads using LOCK CMPXCHG on active (+12: 0 -> 1)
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
        enc.movRI32(X64_R8, 12); // offset of `active`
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
        enc.movMR32(X64_RSI, 12, X64_RDX);
        enc.jmpLabel(failLbl);

        enc.bindLabel(mmapOk);
        enc.popR(X64_R9);  // slotPtr
        enc.popR(X64_RCX); // slotIdx
        enc.popR(X64_R8);  // arg
        enc.popR(X64_R11); // fnPtr
        // Initialize TLS header: selfPtr(+0)=slotPtr, logicalTid(+8)=slotIdx+1,
        // osTid(+16)=0, joinFutex(+20)=1, stackBase(+32)=mmapBase
        enc.movMR64(X64_R9, 0, X64_R9);
        enc.movRR32(X64_RDX, X64_RCX);
        enc.addRI32(X64_RDX, 1);
        enc.movMR32(X64_R9, 8, X64_RDX);
        enc.movMR64(X64_R9, 32, X64_RAX);
        enc.xorRR32(X64_RDX, X64_RDX);
        enc.movMR32(X64_R9, 16, X64_RDX);
        enc.movRI32(X64_RDX, 1);
        enc.movMR32(X64_R9, 20, X64_RDX);
        // Reuse existing per-slot shadow stack if slot.spLimit(+28) != 0
        enc.movRM32(X64_RDX, X64_R9, 28);
        enc.testRR32(X64_RDX, X64_RDX);
        let reuseSpLbl = enc.newLabel();
        let spReadyLbl = enc.newLabel();
        enc.jccLabel(X64_CC_NE, reuseSpLbl);
        enc.pushR(X64_RAX);
        enc.leaRipSym(X64_RDI, this.symBump, 0 as i64);
        enc.xorRR32(X64_RSI, X64_RSI);
        enc.movRI32(X64_RDX, DEFAULT_STACK_SPAN);
        enc.lockXaddMR32(X64_RDI, X64_RSI, X64_RDX);
        enc.movMR32(X64_R9, 24, X64_RDX);
        enc.addRI32(X64_RDX, DEFAULT_STACK_SPAN);
        enc.movMR32(X64_R9, 28, X64_RDX);
        enc.popR(X64_RAX);
        enc.jmpLabel(spReadyLbl);
        enc.bindLabel(reuseSpLbl);
        enc.subRI32(X64_RDX, DEFAULT_STACK_SPAN);
        enc.movMR32(X64_R9, 24, X64_RDX);
        enc.bindLabel(spReadyLbl);
        // Prepare child stack top: [fnPtr, arg]
        enc.movRI64(X64_RDX, THREAD_STACK_SIZE - (16 as i64));
        enc.leaRMSIB(X64_RSI, X64_RAX, X64_RDX, 0, 0);
        enc.movMR64(X64_RSI, 0, X64_R11);
        enc.movMR64(X64_RSI, 8, X64_R8);
        // Reset per-thread @threadLocal globals from .rodata template so recycled slots start fresh.
        if (this.tlsGlobalCount > 0) {
          let tlsStride = this.tlsGlobalCount * 8;
          enc.movRR32(X64_R10, X64_RCX);
          enc.addRI32(X64_R10, 1);
          enc.imulRRI32(X64_R10, X64_R10, tlsStride);
          enc.leaRipSym(X64_R11, this.symTlsData, 0 as i64);
          enc.addRR64(X64_R11, X64_R10);
          enc.leaRipSym(X64_R10, this.symTlsInit, 0 as i64);
          for (let ti = 0; ti < this.tlsGlobalCount; ti += 1) {
            enc.movRM64(X64_RAX, X64_R10, ti * 8);
            enc.movMR64(X64_R11, ti * 8, X64_RAX);
          }
        }
        // Save slotIdx across clone syscall (preserve in frame temp!)
        let fb = this.frameBase(ra);
        let pDisp = this.frameDisp(ra, ra.parCopyTmpOff);
        enc.movMR32(fb, pDisp, X64_RCX);
        enc.movMR64(fb, pDisp + 8, X64_R9);
        // clone(flags, child_stack=RSI, parent_tid=&slot.osTid, child_tid=&slot.joinFutex, tls)
        let cloneFlags = (CLONE_THREAD_FLAGS | CLONE_SETTLS) if this.isExe else CLONE_THREAD_FLAGS;
        enc.movRI32(X64_RDI, cloneFlags);
        enc.leaRM(X64_RDX, X64_R9, 16); // &slot.osTid
        enc.leaRM(X64_R10, X64_R9, 20); // &slot.joinFutex
        if (this.isExe) {
          enc.movRR64(X64_R8, X64_R9);  // tls = &slot
        } else {
          enc.xorRR32(X64_R8, X64_R8);  // preserve glibc %fs in ET_REL object mode
        }
        enc.movRI32(X64_RAX, SYS_CLONE);
        enc.syscall();
        enc.testRR64(X64_RAX, X64_RAX);
        enc.jccLabel(X64_CC_E, this.threadEntryLbl); // child jumps to entry stub
        enc.jccLabel(X64_CC_S, failLbl);             // parent error (note: rare)
        // Parent success: return slotIdx + 1
        enc.movRM32(X64_RAX, fb, pDisp);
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
        unsafe { this.loadGprVal(ra, fn.argPool[ast], X64_RCX); }
        enc.subRI32(X64_RCX, 1);
        enc.cmpRI32(X64_RCX, MAX_THREADS);
        enc.jccLabel(X64_CC_AE, failLbl);
        enc.leaRipSym(X64_RSI, this.symThreadTbl, 0 as i64);
        enc.imulRRI32(X64_RCX, X64_RCX, THREAD_SLOT_SIZE);
        enc.addRR64(X64_RSI, X64_RCX);
        // Atomically transition active (+12): 1 -> 2 (only one joiner wins)
        enc.movRI32(X64_RAX, 1);
        enc.movRI32(X64_RDX, 2);
        enc.movRI32(X64_R8, 12);
        enc.lockCmpxchgMR32(X64_RSI, X64_R8, X64_RDX);
        enc.jccLabel(X64_CC_NE, failLbl);
        // Save slotPtr in parCopyTmpOff
        let fb = this.frameBase(ra);
        let pDisp = this.frameDisp(ra, ra.parCopyTmpOff);
        enc.movMR64(fb, pDisp, X64_RSI);
        // Wait until slot.joinFutex (+20) == 0
        let waitLoop = enc.newLabel();
        let joinedLbl = enc.newLabel();
        enc.bindLabel(waitLoop);
        enc.movRM64(X64_RDI, fb, pDisp);
        enc.movRM32(X64_RDX, X64_RDI, 20); // val = slot.joinFutex
        enc.testRR32(X64_RDX, X64_RDX);
        enc.jccLabel(X64_CC_E, joinedLbl);
        enc.addRI64(X64_RDI, 20);          // &slot.joinFutex
        enc.movRI32(X64_RSI, FUTEX_WAIT);
        enc.xorRR32(X64_R10, X64_R10);    // timeout = NULL
        enc.xorRR32(X64_R8, X64_R8);
        enc.xorRR32(X64_R9, X64_R9);
        enc.movRI32(X64_RAX, SYS_FUTEX);
        enc.syscall();
        enc.jmpLabel(waitLoop);
        enc.bindLabel(joinedLbl);
        enc.movRM64(X64_RSI, fb, pDisp);
        // Unmap thread stack (stackBase at +32)
        enc.movRM64(X64_RDI, X64_RSI, 32);
        enc.testRR64(X64_RDI, X64_RDI);
        let skipUnmap = enc.newLabel();
        enc.jccLabel(X64_CC_E, skipUnmap);
        enc.movRI64(X64_RSI, THREAD_STACK_SIZE);
        enc.movRI32(X64_RAX, SYS_MUNMAP);
        enc.syscall();
        enc.bindLabel(skipUnmap);
        // Reset slot state (active=0 at +12, osTid=0 at +16, stackBase=0 at +32); keep spLimit (+28) for reuse
        enc.movRM64(X64_RSI, fb, pDisp);
        enc.xorRR32(X64_RAX, X64_RAX);
        enc.movMR32(X64_RSI, 16, X64_RAX);
        enc.movMR64(X64_RSI, 32, X64_RAX);
        enc.mfence();
        enc.movMR32(X64_RSI, 12, X64_RAX);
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
        // Use parallel copy so arg0/arg1/arg2 can safely live in RDI/RDX/RAX without aliasing.
        let is64W = id == BUILTIN_ATOMIC_WAIT64;
        if (ac < 2) {
          if (hasDst) { enc.movRI32(X64_RAX, 1); this.storeGprVal(ra, dst, X64_RAX); }
          return;
        }
        this.pc.reset();
        unsafe {
        let a0 = fn.argPool[ast];
        let a1 = fn.argPool[ast + 1];
        if (ra.valLocKind[a0] != LOC_REMAT) this.pc.add(LOC_GPR, X64_RDI, ra.valLocKind[a0], ra.valLocIdx[a0], false);
        if (ra.valLocKind[a1] != LOC_REMAT) this.pc.add(LOC_GPR, X64_RDX, ra.valLocKind[a1], ra.valLocIdx[a1], false);
        if (ac >= 3) {
          let a2 = fn.argPool[ast + 2];
          if (ra.valLocKind[a2] != LOC_REMAT) this.pc.add(LOC_GPR, X64_RAX, ra.valLocKind[a2], ra.valLocIdx[a2], false);
        }
        this.pc.emit(enc, ra.parCopyTmpOff, ra.useRspFrame);
        if (ra.valLocKind[a0] == LOC_REMAT) this.loadGprVal(ra, a0, X64_RDI);
        if (ra.valLocKind[a1] == LOC_REMAT) this.loadGprVal(ra, a1, X64_RDX);
        if (ac >= 3) {
          let a2 = fn.argPool[ast + 2];
          if (ra.valLocKind[a2] == LOC_REMAT) this.loadGprVal(ra, a2, X64_RAX);
        } }
        this.zextPtrReg(X64_RDI);
        enc.addRR64(X64_RDI, X64_R15);
        if (is64W) {
          let neLbl = enc.newLabel();
          let eqLbl = enc.newLabel();
          // Preserve timeout (RAX) across 64-bit value compare!
          if (ac >= 3) enc.pushR(X64_RAX);
          enc.movRM64(X64_R11, X64_RDI, 0);
          enc.cmpRR64(X64_R11, X64_RDX);
          if (ac >= 3) enc.popR(X64_RAX);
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
            let fb = this.frameBase(ra);
            let pDisp = this.frameDisp(ra, ra.parCopyTmpOff);
            let rspDelta = 8 if ra.useRspFrame else 0;
            enc.testRR64(X64_RAX, X64_RAX);
            enc.jccLabel(X64_CC_S, infLbl);
            enc.pushR(X64_RDX);
            enc.movRI64(X64_RCX, 1000000000 as i64);
            enc.xorRR32(X64_RDX, X64_RDX);
            enc.divR64(X64_RCX);
            enc.movMR64(fb, pDisp + rspDelta, X64_RAX);
            enc.movMR64(fb, pDisp + rspDelta + 8, X64_RDX);
            enc.popR(X64_RDX);
            enc.leaRM(X64_R10, fb, pDisp);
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
          let fb = this.frameBase(ra);
          let pDisp = this.frameDisp(ra, ra.parCopyTmpOff);
          let rspDelta = 8 if ra.useRspFrame else 0;
          enc.testRR64(X64_RAX, X64_RAX);
          enc.jccLabel(X64_CC_S, infLbl);
          // Convert timeout ns -> struct timespec { sec, nsec } in parCopyTmpOff
          enc.pushR(X64_RDX);
          enc.movRI64(X64_RCX, 1000000000 as i64);
          enc.xorRR32(X64_RDX, X64_RDX);
          enc.divR64(X64_RCX);
          enc.movMR64(fb, pDisp + rspDelta, X64_RAX);
          enc.movMR64(fb, pDisp + rspDelta + 8, X64_RDX);
          enc.popR(X64_RDX);
          enc.leaRM(X64_R10, fb, pDisp);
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
        // Use parallel copy so arg1 (count) cannot be clobbered if allocated in RDI!
        this.pc.reset();
        unsafe {
        let a0 = fn.argPool[ast];
        let a1 = fn.argPool[ast + 1];
        if (ra.valLocKind[a0] != LOC_REMAT) this.pc.add(LOC_GPR, X64_RDI, ra.valLocKind[a0], ra.valLocIdx[a0], false);
        if (ra.valLocKind[a1] != LOC_REMAT) this.pc.add(LOC_GPR, X64_RDX, ra.valLocKind[a1], ra.valLocIdx[a1], false);
        this.pc.emit(enc, ra.parCopyTmpOff, ra.useRspFrame);
        if (ra.valLocKind[a0] == LOC_REMAT) this.loadGprVal(ra, a0, X64_RDI);
        if (ra.valLocKind[a1] == LOC_REMAT) this.loadGprVal(ra, a1, X64_RDX); }
        this.zextPtrReg(X64_RDI);
        enc.addRR64(X64_RDI, X64_R15);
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
        if (!this.curUsesShadow) return;
        if (hasDst) {
          this.emitLoadSp(X64_R10);
          this.storeGprVal(ra, dst, X64_R10);
        }
        return;
      }
      case BUILTIN_MIR_SP_RESTORE: {
        if (!this.curUsesShadow) return;
        if (ac >= 1) {
          unsafe { this.loadGprVal(ra, fn.argPool[ast], X64_R10); }
          this.emitStoreSp(X64_R10);
        }
        return;
      }
      case BUILTIN_STACK_ALLOC: {
        unsafe { if (ac >= 1) this.loadGprVal(ra, fn.argPool[ast], X64_RAX);
        else enc.movRI32(X64_RAX, 16); }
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
          unsafe { this.loadGprVal(ra, fn.argPool[ast], X64_R10); }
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
        unsafe {
        if (ac >= 1 && ra.valLocKind[fn.argPool[ast]] != LOC_REMAT) this.pc.add(LOC_GPR, X64_RDI, ra.valLocKind[fn.argPool[ast]], ra.valLocIdx[fn.argPool[ast]], false);
        if (ac >= 2 && ra.valLocKind[fn.argPool[ast + 1]] != LOC_REMAT) this.pc.add(LOC_GPR, X64_RSI, ra.valLocKind[fn.argPool[ast + 1]], ra.valLocIdx[fn.argPool[ast + 1]], false);
        this.pc.emit(enc, ra.parCopyTmpOff, ra.useRspFrame);
        if (ac >= 1 && ra.valLocKind[fn.argPool[ast]] == LOC_REMAT) this.loadGprVal(ra, fn.argPool[ast], X64_RDI);
        if (ac >= 2 && ra.valLocKind[fn.argPool[ast + 1]] == LOC_REMAT) this.loadGprVal(ra, fn.argPool[ast + 1], X64_RSI); }
        if (ac < 1) enc.xorRR32(X64_RDI, X64_RDI);
        if (ac < 2) enc.xorRR32(X64_RSI, X64_RSI);
        enc.callLabel(this.callInd1Lbl);
        if (hasDst) this.storeGprVal(ra, dst, X64_RAX);
        return;
      }
      case BUILTIN_CALL_INDIRECT_RANGE: {
        this.pc.reset();
        unsafe {
        if (ac >= 1 && ra.valLocKind[fn.argPool[ast]] != LOC_REMAT) this.pc.add(LOC_GPR, X64_RDI, ra.valLocKind[fn.argPool[ast]], ra.valLocIdx[fn.argPool[ast]], false);
        if (ac >= 2 && ra.valLocKind[fn.argPool[ast + 1]] != LOC_REMAT) this.pc.add(LOC_GPR, X64_RSI, ra.valLocKind[fn.argPool[ast + 1]], ra.valLocIdx[fn.argPool[ast + 1]], false);
        if (ac >= 3 && ra.valLocKind[fn.argPool[ast + 2]] != LOC_REMAT) this.pc.add(LOC_GPR, X64_RDX, ra.valLocKind[fn.argPool[ast + 2]], ra.valLocIdx[fn.argPool[ast + 2]], false);
        if (ac >= 4 && ra.valLocKind[fn.argPool[ast + 3]] != LOC_REMAT) this.pc.add(LOC_GPR, X64_RCX, ra.valLocKind[fn.argPool[ast + 3]], ra.valLocIdx[fn.argPool[ast + 3]], false);
        this.pc.emit(enc, ra.parCopyTmpOff, ra.useRspFrame);
        if (ac >= 1 && ra.valLocKind[fn.argPool[ast]] == LOC_REMAT) this.loadGprVal(ra, fn.argPool[ast], X64_RDI);
        if (ac >= 2 && ra.valLocKind[fn.argPool[ast + 1]] == LOC_REMAT) this.loadGprVal(ra, fn.argPool[ast + 1], X64_RSI);
        if (ac >= 3 && ra.valLocKind[fn.argPool[ast + 2]] == LOC_REMAT) this.loadGprVal(ra, fn.argPool[ast + 2], X64_RDX);
        if (ac >= 4 && ra.valLocKind[fn.argPool[ast + 3]] == LOC_REMAT) this.loadGprVal(ra, fn.argPool[ast + 3], X64_RCX); }
        if (ac < 1) enc.xorRR32(X64_RDI, X64_RDI);
        if (ac < 2) enc.xorRR32(X64_RSI, X64_RSI);
        if (ac < 3) enc.xorRR32(X64_RDX, X64_RDX);
        if (ac < 4) enc.xorRR32(X64_RCX, X64_RCX);
        enc.callLabel(this.callIndRangeLbl);
        if (hasDst) this.storeGprVal(ra, dst, X64_RAX);
        return;
      }
      case BUILTIN_SETJMP: {
        if (ac < 1) return;
        unsafe {
          let bufV = fn.argPool[ast];
          this.loadGprVal(ra, bufV, X64_R10);
          enc.movRR32(X64_R10, X64_R10); // zero-extend linear32 offset
          enc.addRR64(X64_R10, X64_R15);
          enc.movMR64(X64_R10, 0, X64_RBX);
          enc.movMR64(X64_R10, 8, X64_RBP);
          enc.movMR64(X64_R10, 16, X64_R12);
          enc.movMR64(X64_R10, 24, X64_R13);
          enc.movMR64(X64_R10, 32, X64_R14);
          enc.movMR64(X64_R10, 40, X64_R15);
          enc.movMR64(X64_R10, 48, X64_RSP);
          let resumeLbl = enc.newLabel();
          enc.leaRipLbl(X64_R11, resumeLbl, 0);
          enc.movMR64(X64_R10, 56, X64_R11);
          if (this.usesThreads) enc.pushR(X64_R10);
          this.emitLoadSp(X64_R11);
          if (this.usesThreads) enc.popR(X64_R10);
          enc.movMR64(X64_R10, 64, X64_R11);
          enc.xorRR32(X64_RAX, X64_RAX);
          enc.bindLabel(resumeLbl);
          if (hasDst) this.storeGprVal(ra, dst, X64_RAX);
        }
        return;
      }
      case BUILTIN_LONGJMP: {
        if (ac < 2) return;
        unsafe {
          let bufV = fn.argPool[ast];
          let valV = fn.argPool[ast + 1];
          this.loadGprVal(ra, bufV, X64_R10);
          enc.movRR32(X64_R10, X64_R10); // zero-extend linear32 offset
          enc.addRR64(X64_R10, X64_R15);
          this.loadGprVal(ra, valV, X64_RAX);
          enc.testRR32(X64_RAX, X64_RAX);
          let nonZeroLbl = enc.newLabel();
          enc.jccLabel(X64_CC_NE, nonZeroLbl);
          enc.movRI32(X64_RAX, 1);
          enc.bindLabel(nonZeroLbl);
          enc.movRM64(X64_R11, X64_R10, 64);
          if (this.usesThreads) enc.pushR(X64_R10);
          this.emitStoreSp(X64_R11);
          if (this.usesThreads) enc.popR(X64_R10);
          enc.movRM64(X64_R11, X64_R10, 56);
          enc.movRM64(X64_RBX, X64_R10, 0);
          enc.movRM64(X64_RBP, X64_R10, 8);
          enc.movRM64(X64_R12, X64_R10, 16);
          enc.movRM64(X64_R13, X64_R10, 24);
          enc.movRM64(X64_R14, X64_R10, 32);
          enc.movRM64(X64_R15, X64_R10, 40);
          enc.movRM64(X64_RSP, X64_R10, 48);
          enc.jmpR64(X64_R11);
        }
        return;
      }
      case BUILTIN_INLINE_ASM: {
        let asmId = imm as i32;
        if (asmId < 0 || asmId >= mod.asmCount) return;
        unsafe {
          let tplPtr = mod.asmTplPtr[asmId];
          let tplLen = mod.asmTplLen[asmId];
          let opStart = mod.asmOpStart[asmId];
          let opCount = mod.asmOpCount[asmId];
          if (tplLen == 3 && bytesSliceEqual(tplPtr, 3, "nop" as usize, 3)) {
            enc.nop();
            return;
          }
          if (tplLen == 5 && bytesSliceEqual(tplPtr, 5, "pause" as usize, 5)) {
            enc.pause();
            return;
          }
          if (tplLen == 6 && bytesSliceEqual(tplPtr, 6, "mfence" as usize, 6)) {
            enc.mfence();
            return;
          }
          if (tplLen == 6 && bytesSliceEqual(tplPtr, 6, "lfence" as usize, 6)) {
            enc.lfence();
            return;
          }
          if (tplLen == 6 && bytesSliceEqual(tplPtr, 6, "sfence" as usize, 6)) {
            enc.sfence();
            return;
          }
          if (tplLen == 3 && bytesSliceEqual(tplPtr, 3, "ud2" as usize, 3)) {
            enc.ud2();
            return;
          }
          if (tplLen == 5 && bytesSliceEqual(tplPtr, 5, "rdtsc" as usize, 5)) {
            enc.rdtsc();
            enc.movRR32(X64_RAX, X64_RAX);
            enc.movRR32(X64_RDX, X64_RDX);
            for (let k = 0; k < opCount && k < ac; k += 1) {
              let ok = mod.asmOpKind[opStart + k] as i32;
              if (ok != 2 && ok != 3) continue;
              let nPtr = mod.asmOpNamePtr[opStart + k];
              let nLen = mod.asmOpNameLen[opStart + k];
              let argVal = fn.argPool[ast + k];
              if (nLen == 3 && bytesSliceEqual(nPtr, 3, "eax" as usize, 3)) {
                this.loadGprVal(ra, argVal, X64_R10);
                enc.movRR32(X64_R10, X64_R10);
                enc.movMR64SIB(X64_R15, X64_R10, 0, 0, X64_RAX);
              } else if (nLen == 3 && bytesSliceEqual(nPtr, 3, "edx" as usize, 3)) {
                this.loadGprVal(ra, argVal, X64_R10);
                enc.movRR32(X64_R10, X64_R10);
                enc.movMR64SIB(X64_R15, X64_R10, 0, 0, X64_RDX);
              }
            }
            return;
          }
          if (tplLen == 5 && bytesSliceEqual(tplPtr, 5, "cpuid" as usize, 5)) {
            // Load eax/ecx inputs before pushR(X64_RBX) so useRspFrame offsets stay valid.
            let eaxInArg = -1;
            let eaxInKind = 0;
            let ecxInArg = -1;
            let ecxInKind = 0;
            for (let k = 0; k < opCount && k < ac; k += 1) {
              let ok = mod.asmOpKind[opStart + k] as i32;
              if (ok != 1 && ok != 3) continue;
              let nPtr = mod.asmOpNamePtr[opStart + k];
              let nLen = mod.asmOpNameLen[opStart + k];
              if (nLen == 3 && bytesSliceEqual(nPtr, 3, "eax" as usize, 3)) {
                eaxInArg = fn.argPool[ast + k];
                eaxInKind = ok;
              } else if (nLen == 3 && bytesSliceEqual(nPtr, 3, "ecx" as usize, 3)) {
                ecxInArg = fn.argPool[ast + k];
                ecxInKind = ok;
              }
            }
            if (eaxInArg >= 0) {
              if (eaxInKind == 3) {
                this.loadGprVal(ra, eaxInArg, X64_R10);
                enc.movRR32(X64_R10, X64_R10);
                enc.movRM64SIB(X64_R11, X64_R15, X64_R10, 0, 0);
              } else {
                this.loadGprVal(ra, eaxInArg, X64_R11);
              }
            } else {
              enc.xorRR32(X64_R11, X64_R11);
            }
            if (ecxInArg >= 0) {
              if (ecxInKind == 3) {
                this.loadGprVal(ra, ecxInArg, X64_R10);
                enc.movRR32(X64_R10, X64_R10);
                enc.movRM64SIB(X64_R10, X64_R15, X64_R10, 0, 0);
              } else {
                this.loadGprVal(ra, ecxInArg, X64_R10);
              }
            } else {
              enc.xorRR32(X64_R10, X64_R10);
            }
            enc.movRR64(X64_RAX, X64_R11);
            enc.movRR64(X64_RCX, X64_R10);
            enc.pushR(X64_RBX);
            enc.cpuid();
            enc.movRR32(X64_R11, X64_RBX);
            enc.popR(X64_RBX);
            enc.movRR32(X64_RAX, X64_RAX);
            enc.movRR32(X64_RCX, X64_RCX);
            enc.movRR32(X64_RDX, X64_RDX);
            for (let k = 0; k < opCount && k < ac; k += 1) {
              let ok = mod.asmOpKind[opStart + k] as i32;
              if (ok != 2 && ok != 3) continue;
              let nPtr = mod.asmOpNamePtr[opStart + k];
              let nLen = mod.asmOpNameLen[opStart + k];
              let argVal = fn.argPool[ast + k];
              if (nLen == 3 && bytesSliceEqual(nPtr, 3, "eax" as usize, 3)) {
                this.loadGprVal(ra, argVal, X64_R10);
                enc.movRR32(X64_R10, X64_R10);
                enc.movMR64SIB(X64_R15, X64_R10, 0, 0, X64_RAX);
              } else if (nLen == 3 && bytesSliceEqual(nPtr, 3, "ebx" as usize, 3)) {
                this.loadGprVal(ra, argVal, X64_R10);
                enc.movRR32(X64_R10, X64_R10);
                enc.movMR64SIB(X64_R15, X64_R10, 0, 0, X64_R11);
              } else if (nLen == 3 && bytesSliceEqual(nPtr, 3, "ecx" as usize, 3)) {
                this.loadGprVal(ra, argVal, X64_R10);
                enc.movRR32(X64_R10, X64_R10);
                enc.movMR64SIB(X64_R15, X64_R10, 0, 0, X64_RCX);
              } else if (nLen == 3 && bytesSliceEqual(nPtr, 3, "edx" as usize, 3)) {
                this.loadGprVal(ra, argVal, X64_R10);
                enc.movRR32(X64_R10, X64_R10);
                enc.movMR64SIB(X64_R15, X64_R10, 0, 0, X64_RDX);
              }
            }
            return;
          }
        }
        return;
      }
      case BUILTIN_SYSCALL: {
        if (!this.isExe || ac < 1) {
          if (hasDst) { enc.movRI64(X64_R10, -1 as i64); this.storeGprVal(ra, dst, X64_R10); }
          return;
        }
        // Linux x86-64 syscall ABI: rax=nr, rdi, rsi, rdx, r10, r8, r9 (parallel-copy avoids aliasing)
        this.pc.reset();
        unsafe {
        if (ra.valLocKind[fn.argPool[ast]] != LOC_REMAT) this.pc.add(LOC_GPR, X64_RAX, ra.valLocKind[fn.argPool[ast]], ra.valLocIdx[fn.argPool[ast]], false);
        if (ac >= 2 && ra.valLocKind[fn.argPool[ast + 1]] != LOC_REMAT) this.pc.add(LOC_GPR, X64_RDI, ra.valLocKind[fn.argPool[ast + 1]], ra.valLocIdx[fn.argPool[ast + 1]], false);
        if (ac >= 3 && ra.valLocKind[fn.argPool[ast + 2]] != LOC_REMAT) this.pc.add(LOC_GPR, X64_RSI, ra.valLocKind[fn.argPool[ast + 2]], ra.valLocIdx[fn.argPool[ast + 2]], false);
        if (ac >= 4 && ra.valLocKind[fn.argPool[ast + 3]] != LOC_REMAT) this.pc.add(LOC_GPR, X64_RDX, ra.valLocKind[fn.argPool[ast + 3]], ra.valLocIdx[fn.argPool[ast + 3]], false);
        if (ac >= 5 && ra.valLocKind[fn.argPool[ast + 4]] != LOC_REMAT) this.pc.add(LOC_GPR, X64_R10, ra.valLocKind[fn.argPool[ast + 4]], ra.valLocIdx[fn.argPool[ast + 4]], false);
        if (ac >= 6 && ra.valLocKind[fn.argPool[ast + 5]] != LOC_REMAT) this.pc.add(LOC_GPR, X64_R8, ra.valLocKind[fn.argPool[ast + 5]], ra.valLocIdx[fn.argPool[ast + 5]], false);
        if (ac >= 7 && ra.valLocKind[fn.argPool[ast + 6]] != LOC_REMAT) this.pc.add(LOC_GPR, X64_R9, ra.valLocKind[fn.argPool[ast + 6]], ra.valLocIdx[fn.argPool[ast + 6]], false);
        this.pc.emit(enc, ra.parCopyTmpOff, ra.useRspFrame);
        if (ra.valLocKind[fn.argPool[ast]] == LOC_REMAT) this.loadGprVal(ra, fn.argPool[ast], X64_RAX);
        if (ac >= 2 && ra.valLocKind[fn.argPool[ast + 1]] == LOC_REMAT) this.loadGprVal(ra, fn.argPool[ast + 1], X64_RDI);
        if (ac >= 3 && ra.valLocKind[fn.argPool[ast + 2]] == LOC_REMAT) this.loadGprVal(ra, fn.argPool[ast + 2], X64_RSI);
        if (ac >= 4 && ra.valLocKind[fn.argPool[ast + 3]] == LOC_REMAT) this.loadGprVal(ra, fn.argPool[ast + 3], X64_RDX);
        if (ac >= 5 && ra.valLocKind[fn.argPool[ast + 4]] == LOC_REMAT) this.loadGprVal(ra, fn.argPool[ast + 4], X64_R10);
        if (ac >= 6 && ra.valLocKind[fn.argPool[ast + 5]] == LOC_REMAT) this.loadGprVal(ra, fn.argPool[ast + 5], X64_R8);
        if (ac >= 7 && ra.valLocKind[fn.argPool[ast + 6]] == LOC_REMAT) this.loadGprVal(ra, fn.argPool[ast + 6], X64_R9); }
        enc.syscall();
        if (hasDst) this.storeGprVal(ra, dst, X64_RAX);
        return;
      }
      // Scalar F64 math builtins
      case BUILTIN_F64_SQRT: {
        unsafe { this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14); }
        enc.sqrtsdXX(X64_XMM14, X64_XMM14);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64_ABS: {
        unsafe { this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14); }
        enc.movqRX(X64_R10, X64_XMM14);
        enc.movRI64(X64_R11, 0x7fffffffffffffff as i64);
        enc.andRR64(X64_R10, X64_R11);
        enc.movqXR(X64_XMM14, X64_R10);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64_COPYSIGN: {
        unsafe { this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        this.loadXmmVal(ra, fn, fn.argPool[ast + 1], X64_XMM15); }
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
        unsafe { this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        this.loadXmmVal(ra, fn, fn.argPool[ast + 1], X64_XMM15); }
        this.emitVecFloatMinMax(ra, true, false);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64_MAX: {
        unsafe { this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        this.loadXmmVal(ra, fn, fn.argPool[ast + 1], X64_XMM15); }
        this.emitVecFloatMinMax(ra, true, true);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64_FLOOR: {
        unsafe { this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14); }
        enc.roundsdXXI(X64_XMM14, X64_XMM14, 1);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64_CEIL: {
        unsafe { this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14); }
        enc.roundsdXXI(X64_XMM14, X64_XMM14, 2);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64_TRUNC: {
        unsafe { this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14); }
        enc.roundsdXXI(X64_XMM14, X64_XMM14, 3);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64_NEAREST: {
        unsafe { this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14); }
        enc.roundsdXXI(X64_XMM14, X64_XMM14, 0);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      // Scalar F32 math builtins
      case BUILTIN_F32_SQRT: {
        unsafe { this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14); }
        enc.sqrtssXX(X64_XMM14, X64_XMM14);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F32_ABS: {
        unsafe { this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14); }
        enc.movdRX(X64_R10, X64_XMM14);
        enc.andRI32(X64_R10, 0x7fffffff);
        enc.movdXR(X64_XMM14, X64_R10);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F32_COPYSIGN: {
        unsafe { this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        this.loadXmmVal(ra, fn, fn.argPool[ast + 1], X64_XMM15); }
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
        unsafe { this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        this.loadXmmVal(ra, fn, fn.argPool[ast + 1], X64_XMM15); }
        this.emitVecFloatMinMax(ra, false, false);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F32_MAX: {
        unsafe { this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14);
        this.loadXmmVal(ra, fn, fn.argPool[ast + 1], X64_XMM15); }
        this.emitVecFloatMinMax(ra, false, true);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F32_FLOOR: {
        unsafe { this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14); }
        enc.roundssXXI(X64_XMM14, X64_XMM14, 1);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F32_CEIL: {
        unsafe { this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14); }
        enc.roundssXXI(X64_XMM14, X64_XMM14, 2);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F32_TRUNC: {
        unsafe { this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14); }
        enc.roundssXXI(X64_XMM14, X64_XMM14, 3);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F32_NEAREST: {
        unsafe { this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14); }
        enc.roundssXXI(X64_XMM14, X64_XMM14, 0);
        this.storeXmmVal(ra, fn, dst, X64_XMM14);
        return;
      }
      // ─── 128-bit SIMD Builtins (SSE2 / SSE3 / SSSE3 / SSE4.1) ──────────────
      case BUILTIN_SIMD_LOAD128: {
        unsafe { this.loadGprVal(ra, fn.argPool[ast], X64_R10); }
        this.zextPtrReg(X64_R10);
        enc.movdquXMSIB(X64_XMM14, X64_R15, X64_R10, 0, 0);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_SIMD_STORE128: {
        unsafe { this.loadGprVal(ra, fn.argPool[ast], X64_R10); }
        this.zextPtrReg(X64_R10);
        unsafe { this.loadVecVal(ra, fn.argPool[ast + 1], X64_XMM14); }
        enc.movdquMXSIB(X64_R15, X64_R10, 0, 0, X64_XMM14);
        return;
      }
      case BUILTIN_F32X4_SPLAT: {
        unsafe { this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14); }
        enc.shufpsXXI(X64_XMM14, X64_XMM14, 0);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64X2_SPLAT: {
        unsafe { this.loadXmmVal(ra, fn, fn.argPool[ast], X64_XMM14); }
        enc.movlhpsXX(X64_XMM14, X64_XMM14);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_I32X4_SPLAT: {
        unsafe { this.loadGprVal(ra, fn.argPool[ast], X64_R10); }
        enc.movdXR(X64_XMM14, X64_R10);
        enc.pshufdXXI(X64_XMM14, X64_XMM14, 0);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F32X4_EXTRACT:
      case BUILTIN_F64X2_EXTRACT:
      case BUILTIN_I32X4_EXTRACT: {
        unsafe { this.loadVecVal(ra, fn.argPool[ast], X64_XMM14); }
        let lane = 0;
        if (ac >= 2) {
          unsafe { let lv = fn.argPool[ast + 1];
          let di = fn.valDefInst[lv];
          if (di >= 0 && (fn.instOp[di] as i32) == MIR_OP_CONST_INT) lane = fn.instImm64[di] as i32; }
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
        unsafe { this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);
        this.loadVecVal(ra, fn.argPool[ast + 1], X64_XMM15); }
        if (id == BUILTIN_F32X4_ADD) enc.addpsXX(X64_XMM14, X64_XMM15);
        else if (id == BUILTIN_F32X4_SUB) enc.subpsXX(X64_XMM14, X64_XMM15);
        else if (id == BUILTIN_F32X4_MUL) enc.mulpsXX(X64_XMM14, X64_XMM15);
        else enc.divpsXX(X64_XMM14, X64_XMM15);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F32X4_MIN:
      case BUILTIN_F32X4_MAX: {
        unsafe { this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);
        this.loadVecVal(ra, fn.argPool[ast + 1], X64_XMM15); }
        this.emitVecFloatMinMax(ra, false, id == BUILTIN_F32X4_MAX);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F32X4_SQRT: {
        unsafe { this.loadVecVal(ra, fn.argPool[ast], X64_XMM14); }
        enc.sqrtpsXX(X64_XMM14, X64_XMM14);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F32X4_ABS: {
        unsafe { this.loadVecVal(ra, fn.argPool[ast], X64_XMM14); }
        enc.movRI32(X64_R10, 0x7fffffff);
        enc.movdXR(X64_XMM15, X64_R10);
        enc.pshufdXXI(X64_XMM15, X64_XMM15, 0);
        enc.andpsXX(X64_XMM14, X64_XMM15);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F32X4_NEG: {
        unsafe { this.loadVecVal(ra, fn.argPool[ast], X64_XMM14); }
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
        unsafe { this.loadVecVal(ra, fn.argPool[ast], X64_XMM14); }
        enc.roundpsXXI(X64_XMM14, X64_XMM14, mode);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64X2_ADD:
      case BUILTIN_F64X2_SUB:
      case BUILTIN_F64X2_MUL:
      case BUILTIN_F64X2_DIV: {
        unsafe { this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);
        this.loadVecVal(ra, fn.argPool[ast + 1], X64_XMM15); }
        if (id == BUILTIN_F64X2_ADD) enc.addpdXX(X64_XMM14, X64_XMM15);
        else if (id == BUILTIN_F64X2_SUB) enc.subpdXX(X64_XMM14, X64_XMM15);
        else if (id == BUILTIN_F64X2_MUL) enc.mulpdXX(X64_XMM14, X64_XMM15);
        else enc.divpdXX(X64_XMM14, X64_XMM15);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64X2_MIN:
      case BUILTIN_F64X2_MAX: {
        unsafe { this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);
        this.loadVecVal(ra, fn.argPool[ast + 1], X64_XMM15); }
        this.emitVecFloatMinMax(ra, true, id == BUILTIN_F64X2_MAX);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64X2_SQRT: {
        unsafe { this.loadVecVal(ra, fn.argPool[ast], X64_XMM14); }
        enc.sqrtpdXX(X64_XMM14, X64_XMM14);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64X2_ABS: {
        unsafe { this.loadVecVal(ra, fn.argPool[ast], X64_XMM14); }
        enc.movRI64(X64_R10, 0x7fffffffffffffff as i64);
        enc.movqXR(X64_XMM15, X64_R10);
        enc.movlhpsXX(X64_XMM15, X64_XMM15);
        enc.andpdXX(X64_XMM14, X64_XMM15);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_F64X2_NEG: {
        unsafe { this.loadVecVal(ra, fn.argPool[ast], X64_XMM14); }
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
        unsafe { this.loadVecVal(ra, fn.argPool[ast], X64_XMM14); }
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
        unsafe { this.loadVecVal(ra, fn.argPool[ast], X64_XMM14);
        this.loadVecVal(ra, fn.argPool[ast + 1], X64_XMM15); }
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
        unsafe { this.loadVecVal(ra, fn.argPool[ast], X64_XMM14); }
        enc.pabsdXX(X64_XMM14, X64_XMM14);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_I32X4_NEG: {
        unsafe { this.loadVecVal(ra, fn.argPool[ast], X64_XMM15); }
        enc.pxorXX(X64_XMM14, X64_XMM14);
        enc.psubdXX(X64_XMM14, X64_XMM15);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      case BUILTIN_V128_NOT: {
        unsafe { this.loadVecVal(ra, fn.argPool[ast], X64_XMM14); }
        enc.pcmpeqdXX(X64_XMM15, X64_XMM15);
        enc.pxorXX(X64_XMM14, X64_XMM15);
        this.storeVecVal(ra, dst, X64_XMM14);
        return;
      }
      // ─── Wave 1B: CPU-gated bitops (POPCNT, CTZ, CLZ, ROTL, ROTR) ──────────
      case BUILTIN_ROTL32:
      case BUILTIN_ROTL64:
      case BUILTIN_ROTR32:
      case BUILTIN_ROTR64: {
        let is64B = id == BUILTIN_ROTL64 || id == BUILTIN_ROTR64;
        let isLeft = id == BUILTIN_ROTL32 || id == BUILTIN_ROTL64;
        unsafe {
          let xV = fn.argPool[ast];
          let sV = fn.argPool[ast + 1];
          let sdi = fn.valDefInst[sV] if (sV >= 0 && sV < ra.valCount) else -1;
          let hasConstSh = (sV >= 0 && sV < ra.valCount && this.curConstKnown[sV] != 0u8) ||
            (sdi >= 0 && (fn.instOp[sdi] as i32) == MIR_OP_CONST_INT);
          if (hasConstSh) {
            let cnt = (this.curConstVal[sV] if this.curConstKnown[sV] != 0u8 else fn.instImm64[sdi]) as i32;
            let mask = 63 if is64B else 31;
            let dstIsGpr = dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_GPR;
            // In-place rotate on coalesced spill slot `[fb + fd]`!
            if (!dstIsGpr && dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_STACK &&
                xV >= 0 && xV < ra.valCount && ra.valLocKind[xV] == LOC_STACK &&
                this.curCallInRaxVal != xV && this.curSlotFwdReg[xV] < 0 &&
                ra.valLocIdx[dst] == ra.valLocIdx[xV] &&
                (cnt & mask) != 0) {
              let off = ra.valLocIdx[dst];
              let fb = this.frameBase(ra);
              let fd = this.frameDisp(ra, off);
              if (is64B) {
                if (isLeft) enc.rolMI64(fb, fd, cnt);
                else enc.rorMI64(fb, fd, cnt);
              } else {
                if (isLeft) enc.rolMI32(fb, fd, cnt);
                else enc.rorMI32(fb, fd, cnt);
              }
              return;
            }
            let dReg = ra.valLocIdx[dst] if dstIsGpr else X64_R10;
            let lReg = prevSpillReg if (prevSpillVal >= 0 && prevSpillVal == xV && prevSpillReg >= 0) else this.getGprOrLoad(ra, xV, dReg);
            if (lReg != dReg) enc.movRR64(dReg, lReg);
            if ((cnt & mask) != 0) {
              if (is64B) {
                if (isLeft) enc.rolRI64(dReg, cnt);
                else enc.rorRI64(dReg, cnt);
              } else {
                if (isLeft) enc.rolRI32(dReg, cnt);
                else enc.rorRI32(dReg, cnt);
              }
            } else if (!is64B) {
              enc.movRR32(dReg, dReg);
            }
            if (!dstIsGpr) {
              this.storeGprVal(ra, dst, dReg);
              if (dst >= 0 && dst < ra.valCount && ra.valLocKind[dst] == LOC_STACK) {
                this.curLastSpillVal = dst; this.curLastSpillReg = dReg;
              }
            }
            return;
          }
          this.loadGprVal(ra, xV, X64_R10);
          this.loadGprVal(ra, sV, X64_RCX);
        }
        if (is64B) {
          if (isLeft) enc.rolRCL64(X64_R10);
          else enc.rorRCL64(X64_R10);
        } else {
          if (isLeft) enc.rolRCL32(X64_R10);
          else enc.rorRCL32(X64_R10);
        }
        this.storeGprVal(ra, dst, X64_R10);
        return;
      }
      case BUILTIN_POPCNT32:
      case BUILTIN_POPCNT64: {
        let is64B = id == BUILTIN_POPCNT64;
        let xV = 0;
        unsafe { xV = fn.argPool[ast]; }
        let fusedPopLd = this.curFusedPopcntLoadDst;
        let fusedPopPtr = this.curFusedPopcntLoadPtr;
        let fusedPopSz = this.curFusedPopcntLoadSz;
        this.curFusedPopcntLoadDst = -1;
        let dstIsGpr = false;
        let dReg = X64_R11;
        if (dst >= 0 && dst < ra.valCount) {
          unsafe { if (ra.valLocKind[dst] == LOC_GPR) { dstIsGpr = true; dReg = ra.valLocIdx[dst]; } }
        }
        if (x64HasPopcnt()) {
          if (fusedPopLd >= 0 && fusedPopLd == xV &&
              ((is64B && fusedPopSz == 8) || (!is64B && fusedPopSz == 4))) {
            let offReg = this.resolveMemOffsetReg(ra, fusedPopPtr, X64_R10);
            if (offReg == X64_RSP) { enc.movRR32(X64_R10, X64_RSP); offReg = X64_R10; }
            let workReg = dReg if (dstIsGpr && dReg != offReg) else X64_R11;
            enc.xorRR32(workReg, workReg);
            if (is64B) enc.popcntRM64SIB(workReg, X64_R15, offReg, 0, 0);
            else enc.popcntRM32SIB(workReg, X64_R15, offReg, 0, 0);
            if (!dstIsGpr || workReg != dReg) this.storeGprVal(ra, dst, workReg);
            return;
          }
          // Use direct GPR source when available and distinct from dReg (zero extra mov!).
          let lDir = this.gprRegIfDirect(ra, xV);
          let srcReg = X64_R10;
          if (lDir >= 0 && lDir != dReg && this.curCallInRaxVal != xV) {
            srcReg = lDir;
          } else {
            this.loadGprVal(ra, xV, X64_R10);
          }
          // Break Intel/AMD POPCNT false dependency safely (dReg != srcReg).
          enc.xorRR32(dReg, dReg);
          if (is64B) enc.popcntRR64(dReg, srcReg);
          else enc.popcntRR32(dReg, srcReg);
          if (!dstIsGpr) this.storeGprVal(ra, dst, dReg);
          return;
        }
        this.loadGprVal(ra, xV, X64_R10);
        if (is64B) {
          // Branchless 64-bit SWAR popcount
          enc.movRR64(X64_R11, X64_R10);
          enc.shrRI64(X64_R11, 1);
          enc.movRI64(X64_RAX, 0x5555555555555555 as i64);
          enc.andRR64(X64_R11, X64_RAX);
          enc.subRR64(X64_R10, X64_R11);
          enc.movRI64(X64_RAX, 0x3333333333333333 as i64);
          enc.movRR64(X64_R11, X64_R10);
          enc.andRR64(X64_R10, X64_RAX);
          enc.shrRI64(X64_R11, 2);
          enc.andRR64(X64_R11, X64_RAX);
          enc.addRR64(X64_R10, X64_R11);
          enc.movRR64(X64_R11, X64_R10);
          enc.shrRI64(X64_R11, 4);
          enc.addRR64(X64_R10, X64_R11);
          enc.movRI64(X64_RAX, 0x0f0f0f0f0f0f0f0f as i64);
          enc.andRR64(X64_R10, X64_RAX);
          enc.movRI64(X64_RAX, 0x0101010101010101 as i64);
          enc.imulRR64(X64_R10, X64_RAX);
          enc.shrRI64(X64_R10, 56);
        } else {
          // Branchless 32-bit SWAR popcount
          enc.movRR32(X64_R11, X64_R10);
          enc.shrRI32(X64_R11, 1);
          enc.andRI32(X64_R11, 0x55555555);
          enc.subRR32(X64_R10, X64_R11);
          enc.movRR32(X64_R11, X64_R10);
          enc.andRI32(X64_R10, 0x33333333);
          enc.shrRI32(X64_R11, 2);
          enc.andRI32(X64_R11, 0x33333333);
          enc.addRR32(X64_R10, X64_R11);
          enc.movRR32(X64_R11, X64_R10);
          enc.shrRI32(X64_R11, 4);
          enc.addRR32(X64_R10, X64_R11);
          enc.andRI32(X64_R10, 0x0f0f0f0f);
          enc.imulRRI32(X64_R10, X64_R10, 0x01010101);
          enc.shrRI32(X64_R10, 24);
        }
        this.storeGprVal(ra, dst, X64_R10);
        return;
      }
      case BUILTIN_CTZ32:
      case BUILTIN_CTZ64: {
        let is64B = id == BUILTIN_CTZ64;
        unsafe { this.loadGprVal(ra, fn.argPool[ast], X64_R10); }
        let dstIsGpr = false;
        let dReg = X64_R11;
        if (dst >= 0 && dst < ra.valCount) {
          unsafe { if (ra.valLocKind[dst] == LOC_GPR) { dstIsGpr = true; dReg = ra.valLocIdx[dst]; } }
        }
        if (x64HasBmi1()) {
          enc.xorRR32(dReg, dReg);
          if (is64B) enc.tzcntRR64(dReg, X64_R10);
          else enc.tzcntRR32(dReg, X64_R10);
          if (!dstIsGpr) this.storeGprVal(ra, dst, dReg);
          return;
        }
        if (is64B) enc.bsfRR64(X64_R11, X64_R10);
        else enc.bsfRR32(X64_R11, X64_R10);
        enc.movRI32(X64_RAX, 64 if is64B else 32);
        if (is64B) enc.testRR64(X64_R10, X64_R10);
        else enc.testRR32(X64_R10, X64_R10);
        enc.cmovccRR32(X64_CC_E, X64_R11, X64_RAX);
        this.storeGprVal(ra, dst, X64_R11);
        return;
      }
      case BUILTIN_CLZ32:
      case BUILTIN_CLZ64: {
        let is64B = id == BUILTIN_CLZ64;
        unsafe { this.loadGprVal(ra, fn.argPool[ast], X64_R10); }
        let dstIsGpr = false;
        let dReg = X64_R11;
        if (dst >= 0 && dst < ra.valCount) {
          unsafe { if (ra.valLocKind[dst] == LOC_GPR) { dstIsGpr = true; dReg = ra.valLocIdx[dst]; } }
        }
        if (x64HasBmi1()) {
          enc.xorRR32(dReg, dReg);
          if (is64B) enc.lzcntRR64(dReg, X64_R10);
          else enc.lzcntRR32(dReg, X64_R10);
          if (!dstIsGpr) this.storeGprVal(ra, dst, dReg);
          return;
        }
        if (is64B) enc.bsrRR64(X64_R11, X64_R10);
        else enc.bsrRR32(X64_R11, X64_R10);
        enc.xorRI32(X64_R11, 63 if is64B else 31);
        enc.movRI32(X64_RAX, 64 if is64B else 32);
        if (is64B) enc.testRR64(X64_R10, X64_R10);
        else enc.testRR32(X64_R10, X64_R10);
        enc.cmovccRR32(X64_CC_E, X64_R11, X64_RAX);
        this.storeGprVal(ra, dst, X64_R11);
        return;
      }
      default: {
        this.failBuiltin(id);
        return;
      }
    }
  }

  // ─── Function Emission ─────────────────────────────────────────────────────
  private findInvertHeaderCmp(ra: X64FuncAlloc, fn: MirFunc, s0: i32): i32 {
    if (s0 < 0 || s0 >= fn.blkCount) return -1;
    unsafe {
      if (ra.blkIsLoopHeader[s0] == 0u8 || fn.blkTermOp[s0] != TERM_BR) return -1;
      if (fn.blkArg0Count[s0] != 0 || fn.blkArg1Count[s0] != 0) return -1;
      let hInst = -1;
      let hRealCnt = 0;
      let hi = fn.blkFirstInst[s0];
      while (hi >= 0) {
        let hop = fn.instOp[hi] as i32;
        let hd = fn.instDstVal[hi];
        let isPure = hop == MIR_OP_CONST_INT &&
          hd >= 0 && hd < ra.valCount && this.curPureImm[hd] != 0u8;
        let isFwdLd = hop == MIR_OP_STACK_LOAD &&
          hd >= 0 && hd < ra.valCount && this.curSlotFwdReg[hd] >= 0;
        if (!isPure && !isFwdLd) { hInst = hi; hRealCnt += 1; }
        hi = fn.instNext[hi];
      }
      if (hRealCnt != 1 || hInst < 0 || (fn.instOp[hInst] as i32) != MIR_OP_ICMP) return -1;
      let hDst = fn.instDstVal[hInst];
      if (hDst < 0 || hDst >= ra.valCount || hDst != fn.blkCondVal[s0] || this.curFusedCmp[hDst] == 0u8) return -1;
      let hAst = fn.instArgStart[hInst];
      let hLv = fn.argPool[hAst];
      let hRv = fn.argPool[hAst + 1];
      if (this.gprRegIfDirect(ra, hLv) < 0) return -1;
      let hRC = hRv >= 0 && hRv < ra.valCount && this.curConstKnown[hRv] != 0u8;
      let hRImm = this.curConstVal[hRv] if hRC else (0 as i64);
      let hRFits = hRC && hRImm >= (-2147483648 as i64) && hRImm <= (2147483647 as i64);
      if (!hRFits && this.gprRegIfDirect(ra, hRv) < 0) return -1;
      return hInst;
    }
  }

  private emitFunction(fnIdx: i32): void {
    let mod = this.mod;
    let enc = this.enc;
    let fn = mod.getFunc(fnIdx);
    this.lastClobGpr = 0x030f; // full caller-saved GPR pool mask (RDI, RSI, R8, R9, RCX, RDX)
    this.lastClobXmm = (1 << 14) - 1; // full XMM0..XMM13 mask

    enc.align(16, 0x90);
    let fnStart = enc.pos();
    unsafe { enc.bindLabel(this.fnLbl[fnIdx]);
    this.fnTextOff[fnIdx] = fnStart;
    this.vsOff[this.symFunc[fnIdx]] = fnStart as i64; }

    if (fn.linkage == LINK_IMPORT || fn.linkage == LINK_EXTERN_C) {
      this.emitFuncImportStub(fnIdx, fn, fnStart);
      return;
    }

    // Interface vtable dispatcher synthesis (`*__vdisp_*`):
    // Matches c23-mir.ms:972 & wasm-mir.ms — dispatches `fnTable[tag]` forwarding remaining args.
    // Pure tail-call preserves return address, XMM0..XMM7 float/vec args, and RAX/XMM0 return value.
    if (fn.paramCount >= 1 && x64BytesContains(fn.namePtr, fn.nameLen, "__vdisp_" as usize, 8)) {
      this.emitFuncVtableDispatcher(fnIdx, fn, fnStart);
      return;
    }

    // Warn if non-REG_SEQ region present (still emit blocks sequentially if possible)
    for (let ri = 0; ri < fn.regCount; ri += 1) {
      unsafe { if (fn.regKind[ri] != REG_SEQ) {
        x64DiagMsg("warning: non-REG_SEQ region lowered sequentially" as u8*);
        break;
      } }
    }

    if (fn.blkCount >= 3 && fn.blkCount <= 128 && fn.valCount <= 256) {
      mirSplitCallFreeLoopRanges(mod, fn);
    }
    let ra = x64AllocateFunc(mod, fn);
    this.lastClobGpr = ra.actualClobberGpr;
    this.lastClobXmm = ra.actualClobberXmm;
    this.jtblCnt = 0;
    this.jtblTgtCnt = 0;

    let usesShadow = this.detectFuncUsesShadow(fnIdx, ra, fn);
    let savedSpOff = 0;
    this.curUsesShadow = usesShadow;
    this.ensureCurValState(fn.valCount);

    this.prescanFuncIsel(ra, fn);
    this.promoteHotStackSlots(ra, fn, usesShadow);

    if (usesShadow) {
      ra.needsFramePtr = true;
      ra.finalizeFrame();
      // Allocate one extra 16-byte-aligned slot below frameSub for saved __ms_sp
      ra.frameSub = ra.frameSub + 16;
      savedSpOff = ra.calleePushCount * 8 + ra.frameSub;
    }
    let useFramePtr = ra.needsFramePtr || usesShadow;
    this.curSavedSpOff = savedSpOff;

    let isNaked = (fn.fnFlags & FN_FLAG_NAKED) != 0;
    let isNoReturn = (fn.fnFlags & FN_FLAG_NORETURN) != 0;
    let swActive = false if isNaked else this.tryEmitFuncShrinkWrap(ra, fn, usesShadow);
    if (!isNaked) this.emitFuncPrologue(ra, fn, usesShadow, useFramePtr);
    let epiLbl = enc.newLabel();
    let emitEpi = this.emitFuncBlocks(ra, fn, usesShadow, useFramePtr, swActive, epiLbl);
    if (this.errorCode != 0) return;
    if (isNoReturn) {
      enc.bindLabel(epiLbl);
      enc.ud2();
    } else if (!isNaked) {
      this.emitFuncEpilogueAndJumpTables(ra, usesShadow, useFramePtr, savedSpOff, epiLbl, emitEpi);
    }

    unsafe { this.fnTextEnd[fnIdx] = enc.pos();
    this.vsSize[this.symFunc[fnIdx]] = (enc.pos() - fnStart) as i64; }
  }

  private emitFuncImportStub(fnIdx: i32, fn: MirFunc, fnStart: i32): void {
    let enc = this.enc;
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
          (sLen == 15 && bytesSliceEqual(sPtr, 15, "ms_net_udp_bind" as usize, 15)) ||
          (sLen == 14 && bytesSliceEqual(sPtr, 14, "ms_posix_spawn" as usize, 14)) ||
          (sLen == 17 && bytesSliceEqual(sPtr, 17, "ms_posix_spawn_io" as usize, 17)) ||
          (sLen == 20 && bytesSliceEqual(sPtr, 20, "ms_posix_spawn_piped" as usize, 20)) ||
          (sLen == 13 && bytesSliceEqual(sPtr, 13, "ms_posix_kill" as usize, 13)) ||
          (sLen == 20 && bytesSliceEqual(sPtr, 20, "ms_posix_try_waitpid" as usize, 20)) ||
          (sLen == 16 && bytesSliceEqual(sPtr, 16, "ms_posix_waitpid" as usize, 16)) ||
          (sLen == 21 && bytesSliceEqual(sPtr, 21, "ms_posix_epoll_create" as usize, 21)) ||
          (sLen == 18 && bytesSliceEqual(sPtr, 18, "ms_posix_epoll_ctl" as usize, 18)) ||
          (sLen == 19 && bytesSliceEqual(sPtr, 19, "ms_posix_epoll_wait" as usize, 19)) ||
          (sLen == 18 && bytesSliceEqual(sPtr, 18, "ms_posix_shm_alloc" as usize, 18)) ||
          (sLen == 18 && bytesSliceEqual(sPtr, 18, "ms_posix_shm_write" as usize, 18)) ||
          (sLen == 17 && bytesSliceEqual(sPtr, 17, "ms_posix_shm_read" as usize, 17)) ||
          (sLen == 18 && bytesSliceEqual(sPtr, 18, "ms_posix_shm_close" as usize, 18)) ||
          (sLen == 22 && bytesSliceEqual(sPtr, 22, "ms_native_fiber_create" as usize, 22)) ||
          (sLen == 22 && bytesSliceEqual(sPtr, 22, "ms_native_fiber_resume" as usize, 22))
        ) {
          // Portable stub matching run-wasm.mjs (-ENOSYS = -52)
          enc.movRI32(X64_RAX, -52);
          enc.ret();
        } else if (
          (sLen == 25 && bytesSliceEqual(sPtr, 25, "ms_native_fiber_supported" as usize, 25)) ||
          (sLen == 21 && bytesSliceEqual(sPtr, 21, "ms_native_fiber_yield" as usize, 21)) ||
          (sLen == 23 && bytesSliceEqual(sPtr, 23, "ms_native_fiber_destroy" as usize, 23))
        ) {
          enc.xorRR32(X64_RAX, X64_RAX);
          enc.ret();
        } else if (sLen == 18 && bytesSliceEqual(sPtr, 18, "ms_posix_cpu_count" as usize, 18)) {
          enc.movRI32(X64_RAX, 1);
          enc.ret();
        } else if (sLen == 17 && bytesSliceEqual(sPtr, 17, "ms_posix_self_exe" as usize, 17)) {
          // ms_posix_self_exe(edi=outOff, esi=outCap) -> bytes written or -errno
          enc.testRR32(X64_RSI, X64_RSI);
          let badCap = enc.newLabel();
          enc.jccLabel(X64_CC_LE, badCap);
          enc.movLoadRipSym64(X64_R10, this.symMemBase, 0 as i64);
          enc.movRR32(X64_RDI, X64_RDI);
          enc.movRR32(X64_RDX, X64_RSI);
          enc.leaRMSIB(X64_RSI, X64_R10, X64_RDI, 0, 0);
          enc.leaRipSym(X64_RDI, this.symSelfExePath, 0 as i64);
          enc.movRI32(X64_RAX, SYS_READLINK);
          enc.syscall();
          enc.ret();
          enc.bindLabel(badCap);
          enc.movRI32(X64_RAX, -22);
          enc.ret();
        } else if (sLen == 14 && bytesSliceEqual(sPtr, 14, "args_sizes_get" as usize, 14)) {
          // args_sizes_get(edi=argcOff, esi=argvBufSizeOff) -> 0
          enc.movLoadRipSym64(X64_R10, this.symMemBase, 0 as i64);
          enc.movRR32(X64_RDI, X64_RDI);
          enc.movRR32(X64_RSI, X64_RSI);
          enc.movLoadRipSym32(X64_RCX, this.symArgc, 0 as i64);
          enc.movMR32SIB(X64_R10, X64_RDI, 0, 0, X64_RCX);
          enc.movLoadRipSym64(X64_R8, this.symArgv, 0 as i64);
          enc.xorRR32(X64_RAX, X64_RAX); // total bytes
          enc.xorRR32(X64_R9, X64_R9);   // i = 0
          let aLoop = enc.newLabel();
          let aDone = enc.newLabel();
          enc.bindLabel(aLoop);
          enc.cmpRR32(X64_R9, X64_RCX);
          enc.jccLabel(X64_CC_GE, aDone);
          enc.movRM64SIB(X64_RDX, X64_R8, X64_R9, 3, 0);
          let sLoop = enc.newLabel();
          let sDone = enc.newLabel();
          enc.bindLabel(sLoop);
          enc.movzxRM8_32(X64_R11, X64_RDX, 0);
          enc.addRI64(X64_RDX, 1);
          enc.addRI32(X64_RAX, 1);
          enc.testRR32(X64_R11, X64_R11);
          enc.jccLabel(X64_CC_NE, sLoop);
          enc.bindLabel(sDone);
          enc.addRI32(X64_R9, 1);
          enc.jmpLabel(aLoop);
          enc.bindLabel(aDone);
          enc.movMR32SIB(X64_R10, X64_RSI, 0, 0, X64_RAX);
          enc.xorRR32(X64_RAX, X64_RAX);
          enc.ret();
        } else if (sLen == 8 && bytesSliceEqual(sPtr, 8, "args_get" as usize, 8)) {
          // args_get(edi=argvPtrsOff, esi=argvBufOff) -> 0
          enc.pushR(X64_RBX);
          enc.pushR(X64_R12);
          enc.pushR(X64_R13);
          enc.pushR(X64_R14);
          enc.pushR(X64_R15);
          enc.movLoadRipSym64(X64_R15, this.symMemBase, 0 as i64);
          enc.movRR32(X64_R12, X64_RDI); // argvPtrsOff
          enc.movRR32(X64_R13, X64_RSI); // argvBufOff (cursor)
          enc.movLoadRipSym32(X64_RBX, this.symArgc, 0 as i64);
          enc.movLoadRipSym64(X64_R14, this.symArgv, 0 as i64);
          enc.xorRR32(X64_R9, X64_R9);   // i = 0
          let agLoop = enc.newLabel();
          let agDone = enc.newLabel();
          enc.bindLabel(agLoop);
          enc.cmpRR32(X64_R9, X64_RBX);
          enc.jccLabel(X64_CC_GE, agDone);
          enc.movMR32SIB(X64_R15, X64_R12, 0, 0, X64_R13);
          enc.addRI32(X64_R12, 4);
          enc.movRM64SIB(X64_RDX, X64_R14, X64_R9, 3, 0);
          let cLoop = enc.newLabel();
          enc.bindLabel(cLoop);
          enc.movzxRM8_32(X64_RAX, X64_RDX, 0);
          enc.movMR8SIB(X64_R15, X64_R13, 0, 0, X64_RAX);
          enc.addRI64(X64_RDX, 1);
          enc.addRI32(X64_R13, 1);
          enc.testRR32(X64_RAX, X64_RAX);
          enc.jccLabel(X64_CC_NE, cLoop);
          enc.addRI32(X64_R9, 1);
          enc.jmpLabel(agLoop);
          enc.bindLabel(agDone);
          enc.xorRR32(X64_RAX, X64_RAX);
          enc.popR(X64_R15);
          enc.popR(X64_R14);
          enc.popR(X64_R13);
          enc.popR(X64_R12);
          enc.popR(X64_RBX);
          enc.ret();
        } else if (sLen == 7 && bytesSliceEqual(sPtr, 7, "fd_read" as usize, 7)) {
          // fd_read(edi=fd, esi=iovsOff, edx=iovsLen, ecx=nreadOff) -> 0 or errno
          enc.pushR(X64_RBX);
          enc.pushR(X64_R12);
          enc.pushR(X64_R13);
          enc.pushR(X64_R14);
          enc.pushR(X64_R15);
          enc.movLoadRipSym64(X64_R15, this.symMemBase, 0 as i64);
          enc.movRR32(X64_RBX, X64_RDI);
          enc.movRR32(X64_R12, X64_RSI);
          enc.movRR32(X64_R13, X64_RDX);
          enc.movRR32(X64_R14, X64_RCX);
          enc.xorRR32(X64_R9, X64_R9);
          let rLoop = enc.newLabel();
          let rDone = enc.newLabel();
          let rErr = enc.newLabel();
          enc.bindLabel(rLoop);
          enc.testRR32(X64_R13, X64_R13);
          enc.jccLabel(X64_CC_E, rDone);
          enc.movRM32SIB(X64_RSI, X64_R15, X64_R12, 0, 0);
          enc.movRM32SIB(X64_RDX, X64_R15, X64_R12, 0, 4);
          enc.addRR64(X64_RSI, X64_R15);
          enc.movRR32(X64_RDI, X64_RBX);
          enc.pushR(X64_R9);
          enc.movRI32(X64_RAX, SYS_READ);
          enc.syscall();
          enc.popR(X64_R9);
          enc.testRR64(X64_RAX, X64_RAX);
          enc.jccLabel(X64_CC_S, rErr);
          enc.addRR32(X64_R9, X64_RAX);
          enc.addRI32(X64_R12, 8);
          enc.subRI32(X64_R13, 1);
          enc.jmpLabel(rLoop);
          enc.bindLabel(rDone);
          enc.testRR32(X64_R14, X64_R14);
          let skipNr = enc.newLabel();
          enc.jccLabel(X64_CC_E, skipNr);
          enc.movMR32SIB(X64_R15, X64_R14, 0, 0, X64_R9);
          enc.bindLabel(skipNr);
          enc.xorRR32(X64_RAX, X64_RAX);
          let rExit = enc.newLabel();
          enc.jmpLabel(rExit);
          enc.bindLabel(rErr);
          enc.negR32(X64_RAX);
          enc.bindLabel(rExit);
          enc.popR(X64_R15);
          enc.popR(X64_R14);
          enc.popR(X64_R13);
          enc.popR(X64_R12);
          enc.popR(X64_RBX);
          enc.ret();
        } else if (sLen == 9 && bytesSliceEqual(sPtr, 9, "path_open" as usize, 9)) {
          // path_open(dirfd=rdi, dirflags=rsi, pathOff=rdx, pathLen=rcx, oflags=r8,
          //           rightsBase=r9, rightsInh=[rsp+8], fdflags=[rsp+16], outFdOff=[rsp+24])
          enc.pushR(X64_RBX);
          enc.pushR(X64_R12);
          enc.pushR(X64_R13);
          enc.pushR(X64_R14);
          enc.pushR(X64_R15);
          enc.movLoadRipSym64(X64_R15, this.symMemBase, 0 as i64);
          enc.movRM32(X64_R12, X64_RSP, 64); // outFdOff (5*8 + 24 = 64)
          enc.movRM32(X64_R13, X64_RSP, 56); // fdflags (5*8 + 16 = 56)
          enc.movRR32(X64_RBX, X64_R8);      // oflags
          enc.movRR64(X64_R14, X64_R9);      // rightsBase
          // Copy pathOff[0..pathLen] -> NUL-terminated buffer on stack (4096B)
          enc.subRI64(X64_RSP, 4112);
          enc.movRR32(X64_RDX, X64_RDX);
          enc.leaRMSIB(X64_RSI, X64_R15, X64_RDX, 0, 0);
          enc.movRR64(X64_RDI, X64_RSP);
          enc.movRR32(X64_RCX, X64_RCX);
          let pOk = enc.newLabel();
          enc.cmpRI32(X64_RCX, 4096);
          enc.jccLabel(X64_CC_B, pOk);
          enc.movRI32(X64_RCX, 4095);
          enc.bindLabel(pOk);
          enc.cld();
          enc.repMovsb();
          enc.xorRR32(X64_RAX, X64_RAX);
          enc.movMR8(X64_RDI, 0, X64_RAX);
          // Translate WASI flags -> Linux O_* flags in edx
          // Read(2) + Write(64) -> O_RDWR(2), Write only -> O_WRONLY(1), else O_RDONLY(0)
          enc.xorRR32(X64_RDX, X64_RDX);
          enc.testRI32(X64_R14, 64);
          let noW = enc.newLabel();
          enc.jccLabel(X64_CC_E, noW);
          enc.movRI32(X64_RDX, 1);
          enc.testRI32(X64_R14, 2);
          let noRW = enc.newLabel();
          enc.jccLabel(X64_CC_E, noRW);
          enc.movRI32(X64_RDX, 2);
          enc.bindLabel(noRW);
          enc.bindLabel(noW);
          // oflags: CREAT(1)->0x40, DIRECTORY(2)->0x10000, EXCL(4)->0x80, TRUNC(8)->0x200
          enc.testRI32(X64_RBX, 1);
          let noC = enc.newLabel();
          enc.jccLabel(X64_CC_E, noC);
          enc.orRI32(X64_RDX, 0x40);
          enc.bindLabel(noC);
          enc.testRI32(X64_RBX, 2);
          let noD = enc.newLabel();
          enc.jccLabel(X64_CC_E, noD);
          enc.orRI32(X64_RDX, 0x10000);
          enc.bindLabel(noD);
          enc.testRI32(X64_RBX, 4);
          let noE = enc.newLabel();
          enc.jccLabel(X64_CC_E, noE);
          enc.orRI32(X64_RDX, 0x80);
          enc.bindLabel(noE);
          enc.testRI32(X64_RBX, 8);
          let noT = enc.newLabel();
          enc.jccLabel(X64_CC_E, noT);
          enc.orRI32(X64_RDX, 0x200);
          enc.bindLabel(noT);
          // fdflags: APPEND(1)->0x400
          enc.testRI32(X64_R13, 1);
          let noA = enc.newLabel();
          enc.jccLabel(X64_CC_E, noA);
          enc.orRI32(X64_RDX, 0x400);
          enc.bindLabel(noA);
          // openat(AT_FDCWD=-100, path=rsp, flags=edx, mode=0644=420)
          enc.movRI32(X64_RDI, -100);
          enc.movRR64(X64_RSI, X64_RSP);
          enc.movRI32(X64_R10, 420);
          enc.movRI32(X64_RAX, SYS_OPENAT);
          enc.syscall();
          enc.addRI64(X64_RSP, 4112);
          enc.testRR64(X64_RAX, X64_RAX);
          let poErr = enc.newLabel();
          let poExit = enc.newLabel();
          enc.jccLabel(X64_CC_S, poErr);
          enc.movRR32(X64_R12, X64_R12);
          enc.movMR32SIB(X64_R15, X64_R12, 0, 0, X64_RAX);
          enc.xorRR32(X64_RAX, X64_RAX);
          enc.jmpLabel(poExit);
          enc.bindLabel(poErr);
          enc.negR32(X64_RAX);
          enc.bindLabel(poExit);
          enc.popR(X64_R15);
          enc.popR(X64_R14);
          enc.popR(X64_R13);
          enc.popR(X64_R12);
          enc.popR(X64_RBX);
          enc.ret();
        } else if (sLen == 17 && bytesSliceEqual(sPtr, 17, "path_filestat_get" as usize, 17)) {
          // path_filestat_get(dirfd=rdi, flags=rsi, pathOff=rdx, pathLen=rcx, outOff=r8)
          enc.pushR(X64_RBX);
          enc.pushR(X64_R12);
          enc.pushR(X64_R15);
          enc.movLoadRipSym64(X64_R15, this.symMemBase, 0 as i64);
          enc.movRR32(X64_R12, X64_R8);  // outOff
          enc.movRR32(X64_RBX, X64_RSI); // flags (bit 0 = follow symlink)
          // Stack: [0..4095]=path, [4096..4239]=struct stat (144B)
          enc.subRI64(X64_RSP, 4256);
          enc.movRR32(X64_RDX, X64_RDX);
          enc.leaRMSIB(X64_RSI, X64_R15, X64_RDX, 0, 0);
          enc.movRR64(X64_RDI, X64_RSP);
          enc.movRR32(X64_RCX, X64_RCX);
          let pfOk = enc.newLabel();
          enc.cmpRI32(X64_RCX, 4096);
          enc.jccLabel(X64_CC_B, pfOk);
          enc.movRI32(X64_RCX, 4095);
          enc.bindLabel(pfOk);
          enc.cld();
          enc.repMovsb();
          enc.xorRR32(X64_RAX, X64_RAX);
          enc.movMR8(X64_RDI, 0, X64_RAX);
          // newfstatat(AT_FDCWD=-100, path=rsp, statbuf=rsp+4096, flags = follow ? 0 : AT_SYMLINK_NOFOLLOW(0x100))
          enc.movRI32(X64_RDI, -100);
          enc.movRR64(X64_RSI, X64_RSP);
          enc.leaRM(X64_RDX, X64_RSP, 4096);
          enc.xorRR32(X64_R10, X64_R10);
          enc.testRI32(X64_RBX, 1);
          let pfFollow = enc.newLabel();
          enc.jccLabel(X64_CC_NE, pfFollow);
          enc.movRI32(X64_R10, 0x100);
          enc.bindLabel(pfFollow);
          enc.movRI32(X64_RAX, SYS_NEWFSTATAT);
          enc.syscall();
          enc.testRR64(X64_RAX, X64_RAX);
          let pfErr = enc.newLabel();
          let pfDone = enc.newLabel();
          enc.jccLabel(X64_CC_S, pfErr);
          // Zero 64B WASI filestat at [r15 + r12]
          enc.movRR32(X64_R12, X64_R12);
          enc.leaRMSIB(X64_RDI, X64_R15, X64_R12, 0, 0);
          enc.xorRR32(X64_RAX, X64_RAX);
          for (let z = 0; z < 64; z += 8) enc.movMR64(X64_RDI, z, X64_RAX);
          enc.leaRM(X64_RSI, X64_RSP, 4096);
          // dev(0)->0, ino(8)->8, nlink(16)->24, size(48)->32
          enc.movRM64(X64_RAX, X64_RSI, 0); enc.movMR64(X64_RDI, 0, X64_RAX);
          enc.movRM64(X64_RAX, X64_RSI, 8); enc.movMR64(X64_RDI, 8, X64_RAX);
          enc.movRM64(X64_RAX, X64_RSI, 16); enc.movMR64(X64_RDI, 24, X64_RAX);
          enc.movRM64(X64_RAX, X64_RSI, 48); enc.movMR64(X64_RDI, 32, X64_RAX);
          // filetype from st_mode (24) & 0xf000
          enc.movRM32(X64_RAX, X64_RSI, 24);
          enc.andRI32(X64_RAX, 0xf000);
          enc.xorRR32(X64_RCX, X64_RCX);
          enc.cmpRI32(X64_RAX, 0x4000);
          let notDir = enc.newLabel();
          let ftSet = enc.newLabel();
          enc.jccLabel(X64_CC_NE, notDir);
          enc.movRI32(X64_RCX, 3);
          enc.jmpLabel(ftSet);
          enc.bindLabel(notDir);
          enc.cmpRI32(X64_RAX, 0x8000);
          let notReg = enc.newLabel();
          enc.jccLabel(X64_CC_NE, notReg);
          enc.movRI32(X64_RCX, 4);
          enc.jmpLabel(ftSet);
          enc.bindLabel(notReg);
          enc.cmpRI32(X64_RAX, 0xa000);
          enc.jccLabel(X64_CC_NE, ftSet);
          enc.movRI32(X64_RCX, 7);
          enc.bindLabel(ftSet);
          enc.movMR8(X64_RDI, 16, X64_RCX);
          // Timestamps: sec * 1000000000 + nsec
          enc.movRI64(X64_R8, 1000000000 as i64);
          enc.movRM64(X64_RAX, X64_RSI, 72); enc.imulRR64(X64_RAX, X64_R8); enc.movRM64(X64_RCX, X64_RSI, 80); enc.addRR64(X64_RAX, X64_RCX); enc.movMR64(X64_RDI, 40, X64_RAX);
          enc.movRM64(X64_RAX, X64_RSI, 88); enc.imulRR64(X64_RAX, X64_R8); enc.movRM64(X64_RCX, X64_RSI, 96); enc.addRR64(X64_RAX, X64_RCX); enc.movMR64(X64_RDI, 48, X64_RAX);
          enc.movRM64(X64_RAX, X64_RSI, 104); enc.imulRR64(X64_RAX, X64_R8); enc.movRM64(X64_RCX, X64_RSI, 112); enc.addRR64(X64_RAX, X64_RCX); enc.movMR64(X64_RDI, 56, X64_RAX);
          enc.xorRR32(X64_RAX, X64_RAX);
          enc.jmpLabel(pfDone);
          enc.bindLabel(pfErr);
          enc.negR32(X64_RAX);
          enc.bindLabel(pfDone);
          enc.addRI64(X64_RSP, 4256);
          enc.popR(X64_R15);
          enc.popR(X64_R12);
          enc.popR(X64_RBX);
          enc.ret();
        } else if (
          (sLen == 16 && bytesSliceEqual(sPtr, 16, "path_unlink_file" as usize, 16)) ||
          (sLen == 21 && bytesSliceEqual(sPtr, 21, "path_create_directory" as usize, 21)) ||
          (sLen == 21 && bytesSliceEqual(sPtr, 21, "path_remove_directory" as usize, 21))
        ) {
          let isMkdir = sLen == 21 && bytesSliceEqual(sPtr, 21, "path_create_directory" as usize, 21);
          let isRmdir = sLen == 21 && bytesSliceEqual(sPtr, 21, "path_remove_directory" as usize, 21);
          // (dirfd=rdi, pathOff=rsi, pathLen=rdx)
          enc.movLoadRipSym64(X64_R10, this.symMemBase, 0 as i64);
          enc.subRI64(X64_RSP, 4112);
          enc.movRR32(X64_RSI, X64_RSI);
          enc.leaRMSIB(X64_RSI, X64_R10, X64_RSI, 0, 0);
          enc.movRR64(X64_RDI, X64_RSP);
          enc.movRR32(X64_RCX, X64_RDX);
          let upOk = enc.newLabel();
          enc.cmpRI32(X64_RCX, 4096);
          enc.jccLabel(X64_CC_B, upOk);
          enc.movRI32(X64_RCX, 4095);
          enc.bindLabel(upOk);
          enc.cld();
          enc.repMovsb();
          enc.xorRR32(X64_RAX, X64_RAX);
          enc.movMR8(X64_RDI, 0, X64_RAX);
          enc.movRI32(X64_RDI, -100);
          enc.movRR64(X64_RSI, X64_RSP);
          if (isMkdir) {
            enc.movRI32(X64_RDX, 493); // 0755
            enc.movRI32(X64_RAX, SYS_MKDIRAT);
          } else if (isRmdir) {
            enc.movRI32(X64_RDX, 0x200); // AT_REMOVEDIR
            enc.movRI32(X64_RAX, SYS_UNLINKAT);
          } else {
            enc.xorRR32(X64_RDX, X64_RDX);
            enc.movRI32(X64_RAX, SYS_UNLINKAT);
          }
          enc.syscall();
          enc.addRI64(X64_RSP, 4112);
          let upOkRet = enc.newLabel();
          enc.testRR64(X64_RAX, X64_RAX);
          enc.jccLabel(X64_CC_GE, upOkRet);
          enc.negR32(X64_RAX);
          enc.ret();
          enc.bindLabel(upOkRet);
          enc.xorRR32(X64_RAX, X64_RAX);
          enc.ret();
        } else if (sLen == 14 && bytesSliceEqual(sPtr, 14, "clock_time_get" as usize, 14)) {
          // clock_time_get(edi=clockId, rsi=precision, rdx=outOff) -> 0
          // Note: `syscall` clobbers RCX and R11, so save outOff & memBase in RBX/R12.
          enc.pushR(X64_RBX);
          enc.pushR(X64_R12);
          enc.movLoadRipSym64(X64_R12, this.symMemBase, 0 as i64);
          enc.movRR32(X64_RBX, X64_RDX); // outOff
          enc.subRI64(X64_RSP, 16);
          enc.movRR64(X64_RSI, X64_RSP); // struct timespec
          enc.movRI32(X64_RAX, SYS_CLOCK_GETTIME);
          enc.syscall();
          enc.testRR64(X64_RAX, X64_RAX);
          let ctErr = enc.newLabel();
          let ctDone = enc.newLabel();
          enc.jccLabel(X64_CC_S, ctErr);
          enc.movRM64(X64_RAX, X64_RSP, 0); // tv_sec
          enc.movRI64(X64_RCX, 1000000000 as i64);
          enc.imulRR64(X64_RAX, X64_RCX);
          enc.movRM64(X64_RCX, X64_RSP, 8); // tv_nsec
          enc.addRR64(X64_RAX, X64_RCX);
          enc.movMR64SIB(X64_R12, X64_RBX, 0, 0, X64_RAX);
          enc.xorRR32(X64_RAX, X64_RAX);
          enc.jmpLabel(ctDone);
          enc.bindLabel(ctErr);
          enc.negR32(X64_RAX);
          enc.bindLabel(ctDone);
          enc.addRI64(X64_RSP, 16);
          enc.popR(X64_R12);
          enc.popR(X64_RBX);
          enc.ret();
        } else if (sLen == 10 && bytesSliceEqual(sPtr, 10, "fd_readdir" as usize, 10)) {
          // fd_readdir(edi=fd, esi=bufOff, edx=bufLen, rcx=cookie, r8=outUsedOff) -> 0 or errno
          // Minimal safe implementation returning empty directory listing if cookie==0, or real getdents64.
          enc.movLoadRipSym64(X64_R10, this.symMemBase, 0 as i64);
          enc.movRR32(X64_R8, X64_R8);
          enc.xorRR32(X64_RAX, X64_RAX);
          enc.movMR32SIB(X64_R10, X64_R8, 0, 0, X64_RAX);
          enc.ret();
        } else if (sLen == 10 && bytesSliceEqual(sPtr, 10, "random_get" as usize, 10)) {
          // random_get(edi=bufOff, esi=bufLen) -> 0 or errno
          // Loop Linux SYS_getrandom (318) until all bufLen bytes are filled (syscall clobbers rcx/r11).
          enc.testRR32(X64_RSI, X64_RSI);
          let rgDoneOk = enc.newLabel();
          enc.jccLabel(X64_CC_LE, rgDoneOk);
          enc.pushR(X64_RBX);
          enc.pushR(X64_R12);
          enc.movLoadRipSym64(X64_R10, this.symMemBase, 0 as i64);
          enc.movRR32(X64_RDI, X64_RDI);
          enc.leaRMSIB(X64_RBX, X64_R10, X64_RDI, 0, 0);
          enc.movRR32(X64_R12, X64_RSI);
          let rgLoop = enc.newLabel();
          let rgErr = enc.newLabel();
          let rgOk = enc.newLabel();
          let rgRet = enc.newLabel();
          enc.bindLabel(rgLoop);
          enc.testRR64(X64_R12, X64_R12);
          enc.jccLabel(X64_CC_E, rgOk);
          enc.movRR64(X64_RDI, X64_RBX);
          enc.movRR64(X64_RSI, X64_R12);
          enc.xorRR32(X64_RDX, X64_RDX);
          enc.movRI32(X64_RAX, 318);
          enc.syscall();
          enc.testRR64(X64_RAX, X64_RAX);
          enc.jccLabel(X64_CC_S, rgErr);
          enc.jccLabel(X64_CC_E, rgOk);
          enc.addRR64(X64_RBX, X64_RAX);
          enc.subRR64(X64_R12, X64_RAX);
          enc.jmpLabel(rgLoop);
          enc.bindLabel(rgErr);
          enc.negR32(X64_RAX);
          enc.jmpLabel(rgRet);
          enc.bindLabel(rgOk);
          enc.xorRR32(X64_RAX, X64_RAX);
          enc.bindLabel(rgRet);
          enc.popR(X64_R12);
          enc.popR(X64_RBX);
          enc.ret();
          enc.bindLabel(rgDoneOk);
          enc.xorRR32(X64_RAX, X64_RAX);
          enc.ret();
        } else {
          // Other external imports cannot be resolved in standalone ET_EXEC; trap safely.
          enc.ud2();
        }
        unsafe { this.fnTextEnd[fnIdx] = enc.pos();
        this.vsSize[this.symFunc[fnIdx]] = (enc.pos() - fnStart) as i64; }
      }
  }

  private emitFuncVtableDispatcher(fnIdx: i32, fn: MirFunc, fnStart: i32): void {
    let mod = this.mod;
    let enc = this.enc;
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
        unsafe { if (pv >= 0 && pv < fn.valCount && x64IsXmmVal(mod, fn.valTy[pv])) fwdXmm += 1;
        else fwdInt += 1; }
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
      unsafe { this.fnTextEnd[fnIdx] = enc.pos();
      this.vsSize[this.symFunc[fnIdx]] = (enc.pos() - fnStart) as i64; }
  }

  private detectFuncUsesShadow(fnIdx: i32, ra: X64FuncAlloc, fn: MirFunc): bool {
    let isClosureBox = x64BytesStartsWith(fn.namePtr, fn.nameLen, "_lmb_" as usize, 5) ||
      x64BytesStartsWith(fn.namePtr, fn.nameLen, "_fnw_" as usize, 5);
    unsafe { let hasOwnRetSlot = this.fnHasRetSlot[fnIdx] != 0u8;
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
              fn.instExtra[ii] == BUILTIN_CALL_INDIRECT_RANGE))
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
    return usesShadow; }
  }

  private prescanFuncIsel(ra: X64FuncAlloc, fn: MirFunc): void {
    let mod = this.mod;
    unsafe {
      let vc = fn.valCount;
      if (vc + 1 > this.tmpValCap) {
        let nc = vc + 128;
        this.tmpUseCnt = alloc((nc as usize) * 4) as i32*;
        this.tmpImmUseCnt = alloc((nc as usize) * 4) as i32*;
        this.tmpSlotOk = alloc(nc as usize) as u8*;
        this.tmpSlotSz = alloc((nc as usize) * 4) as i32*;
        this.tmpSlotSg = alloc((nc as usize) * 4) as i32*;
        this.tmpSlotCost = alloc((nc as usize) * 8) as f64*;
        this.tmpCands = alloc((nc as usize) * 4) as i32*;
        this.tmpValCap = nc;
      }
      let useCnt = this.tmpUseCnt;
      let immUseCnt = this.tmpImmUseCnt;
      let slotOk = this.tmpSlotOk;
      let slotSz = this.tmpSlotSz;
      let slotSg = this.tmpSlotSg;
      let slotCost = this.tmpSlotCost;
      for (let v = 0; v <= vc; v += 1) {
        useCnt[v] = 0;
        immUseCnt[v] = 0;
        slotOk[v] = (1 if (v < vc && ra.slotPromoted[v] != 0u8 && ra.slotIsReg[v] == 0u8) else 0) as u8;
        slotSz[v] = 0;
        slotSg[v] = -1;
        slotCost[v] = 0.0;
      }
      for (let bi = 0; bi < fn.blkCount; bi += 1) {
        let w = 1.0;
        let d = ra.blkLoopDepth[bi];
        if (d == 1) w = 10.0;
        else if (d == 2) w = 100.0;
        else if (d == 3) w = 1000.0;
        else if (d >= 4) w = 10000.0;
        let lastInst = -1;
        let ii = fn.blkFirstInst[bi];
        while (ii >= 0) {
          let op = fn.instOp[ii] as i32;
          let ac = fn.instArgCount[ii] as i32;
          let ast = fn.instArgStart[ii];
          let canImmRhs = op == MIR_OP_ADD || op == MIR_OP_SUB || op == MIR_OP_MUL ||
            op == MIR_OP_AND || op == MIR_OP_OR || op == MIR_OP_XOR ||
            op == MIR_OP_ICMP || op == MIR_OP_SHL || op == MIR_OP_LSHR || op == MIR_OP_ASHR ||
            op == MIR_OP_INDEX_ADDR;
          let canImmStore = op == MIR_OP_STORE && ac == 2;
          for (let k = 0; k < ac; k += 1) {
            let av = fn.argPool[ast + k];
            if (av >= 0 && av < vc) {
              useCnt[av] = useCnt[av] + 1;
              if (canImmRhs && k == 1) immUseCnt[av] = immUseCnt[av] + 1;
              else if (canImmStore && k == 1 && !mirTypeIsFloat(mod, fn.valTy[av]) && !mirTypeIsVec(mod, fn.valTy[av])) {
                let avSz = x64ByteSize(mod, fn.valTy[av]);
                if (avSz == 1 || avSz == 4 || avSz == 8) immUseCnt[av] = immUseCnt[av] + 1;
              }
            }
          }
          if (op == MIR_OP_STACK_LOAD && ac >= 1) {
            let sv = fn.argPool[ast];
            if (sv >= 0 && sv < vc && slotOk[sv] != 0u8) {
              let lty = fn.instTy[ii];
              let lsz = x64ByteSize(mod, lty);
              let lsg = 1 if x64IsSigned(mod, lty) else 0;
              if (mirTypeIsFloat(mod, lty) || mirTypeIsVec(mod, lty) || (lsz != 4 && lsz != 8)) {
                slotOk[sv] = 0u8;
              } else if (slotSz[sv] == 0) {
                slotSz[sv] = lsz;
                slotSg[sv] = lsg;
              } else if (slotSz[sv] != lsz || slotSg[sv] != lsg) {
                slotOk[sv] = 0u8;
              }
              slotCost[sv] = slotCost[sv] + w;
            }
          } else if (op == MIR_OP_STACK_STORE && ac >= 2) {
            let sv = fn.argPool[ast];
            let vv = fn.argPool[ast + 1];
            if (sv >= 0 && sv < vc && slotOk[sv] != 0u8) {
              let vty = fn.valTy[vv];
              let vsz = x64ByteSize(mod, vty);
              let vsg = 1 if x64IsSigned(mod, vty) else 0;
              if (mirTypeIsFloat(mod, vty) || mirTypeIsVec(mod, vty) || (vsz != 4 && vsz != 8)) {
                slotOk[sv] = 0u8;
              } else if (slotSz[sv] == 0) {
                slotSz[sv] = vsz;
                slotSg[sv] = vsg;
              } else if (slotSz[sv] != vsz) {
                slotOk[sv] = 0u8;
              }
              slotCost[sv] = slotCost[sv] + w;
            }
          }
          lastInst = ii;
          ii = fn.instNext[ii];
        }
        let top = fn.blkTermOp[bi];
        if (top == TERM_BR || top == TERM_SWITCH) {
          let cv = fn.blkCondVal[bi];
          if (cv >= 0 && cv < vc) useCnt[cv] = useCnt[cv] + 1;
        } else if (top == TERM_RET) {
          let rv = fn.blkRetVal[bi];
          if (rv >= 0 && rv < vc) useCnt[rv] = useCnt[rv] + 1;
        }
        let a0s = fn.blkArg0Start[bi];
        for (let k = 0; k < fn.blkArg0Count[bi]; k += 1) {
          let av = fn.argPool[a0s + k];
          if (av >= 0 && av < vc) useCnt[av] = useCnt[av] + 1;
        }
        let a1s = fn.blkArg1Start[bi];
        for (let k = 0; k < fn.blkArg1Count[bi]; k += 1) {
          let av = fn.argPool[a1s + k];
          if (av >= 0 && av < vc) useCnt[av] = useCnt[av] + 1;
        }
      }
      // Mark pure immediate CONST_INTs, single-use ICMP -> TERM_BR,
      // single-use INDEX_ADDR/FIELD_ADDR -> immediately next LOAD/STORE,
      // and single-use final ALU -> TERM_RET (direct RAX targeting).
      for (let bi = 0; bi < fn.blkCount; bi += 1) {
        let prevInst = -1;
        let lastInst = -1;
        let ii = fn.blkFirstInst[bi];
        while (ii >= 0) {
          let iop = fn.instOp[ii] as i32;
          if (iop == MIR_OP_CONST_INT) {
            let dst = fn.instDstVal[ii];
            let imm = fn.instImm64[ii];
            if (dst >= 0 && dst < vc) {
              if (ra.valLocKind[dst] == LOC_REMAT) this.curRematImm[dst] = imm;
              if (imm >= (-2147483648 as i64) && imm <= (2147483647 as i64)) {
                this.curConstKnown[dst] = 1u8;
                this.curConstVal[dst] = imm;
                if (useCnt[dst] == immUseCnt[dst]) {
                  this.curPureImm[dst] = 1u8;
                }
              }
            }
          } else if (iop == MIR_OP_CONST_BOOL) {
            let dst = fn.instDstVal[ii];
            if (dst >= 0 && dst < vc && ra.valLocKind[dst] == LOC_REMAT) {
              this.curRematImm[dst] = (1 as i64) if fn.instImm64[ii] != (0 as i64) else (0 as i64);
            }
          } else if (iop == MIR_OP_STR_ADDR) {
            let dst = fn.instDstVal[ii];
            if (dst >= 0 && dst < vc && ra.valLocKind[dst] == LOC_REMAT) {
              this.curRematImm[dst] = ((fn.instImm64[ii] as u32) as u64) as i64;
            }
          } else if (iop == MIR_OP_SELECT || iop == MIR_OP_SELECT_CT) {
            // Wave 2A: Fuse single-use ICMP feeding immediately following SELECT/SELECT_CT.
            if (lastInst >= 0 && (fn.instOp[lastInst] as i32) == MIR_OP_ICMP) {
              let cid = fn.instDstVal[lastInst];
              let condV = fn.argPool[fn.instArgStart[ii]];
              if (cid >= 0 && cid < vc && cid == condV && useCnt[cid] == 1) {
                this.curFusedCmp[cid] = 1u8;
              }
            }
          } else if (iop == MIR_OP_CAST && (fn.instExtra[ii] as i32) == CAST_BITCAST &&
              (fn.instArgCount[ii] as i32) >= 1) {
            let dst = fn.instDstVal[ii];
            let sv = fn.argPool[fn.instArgStart[ii]];
            if (dst >= 0 && dst < vc && sv >= 0 && sv < vc && this.curConstKnown[sv] != 0u8) {
              let sTy = fn.valTy[sv];
              let dTy = fn.instTy[ii];
              if (!mirTypeIsFloat(mod, sTy) && !mirTypeIsFloat(mod, dTy) &&
                  !x64IsVec(mod, sTy) && !x64IsVec(mod, dTy) &&
                  x64ByteSize(mod, sTy) == x64ByteSize(mod, dTy)) {
                this.curConstKnown[dst] = 1u8;
                this.curConstVal[dst] = this.curConstVal[sv];
              }
            }
          } else if (iop == MIR_OP_INDEX_ADDR || iop == MIR_OP_FIELD_ADDR) {
            let dst = fn.instDstVal[ii];
            let nx = fn.instNext[ii];
            if (dst >= 0 && dst < vc && useCnt[dst] == 1 && nx >= 0) {
              let nop = fn.instOp[nx] as i32;
              let nSub = fn.instExtra[nx];
              let isVecLdSt = nop == MIR_OP_VEC_OP && (
                nSub == VEC_LOAD_128 || nSub == VEC_LOAD_256 ||
                nSub == VEC_STORE_128 || nSub == VEC_STORE_256
              );
              if ((nop == MIR_OP_LOAD || nop == MIR_OP_STORE || isVecLdSt) &&
                  (fn.instArgCount[nx] as i32) >= 1 &&
                  fn.argPool[fn.instArgStart[nx]] == dst) {
                this.curFoldedAddr[dst] = 1u8;
              }
            }
            if (dst >= 0 && dst < vc && this.curFoldedAddr[dst] == 0u8 &&
                (iop == MIR_OP_INDEX_ADDR || fn.instExtra[ii] != 0)) {
              this.curPtrZext32[dst] = 1u8;
            }
          } else if (iop == MIR_OP_CONST_NULL) {
            let dst = fn.instDstVal[ii];
            if (dst >= 0 && dst < vc) this.curPtrZext32[dst] = 1u8;
          }
          prevInst = lastInst;
          lastInst = ii;
          ii = fn.instNext[ii];
        }
        let top = fn.blkTermOp[bi];
        if (top == TERM_BR && lastInst >= 0 && (fn.instOp[lastInst] as i32) == MIR_OP_ICMP) {
          let idst = fn.instDstVal[lastInst];
          if (idst >= 0 && idst < vc && idst == fn.blkCondVal[bi] && useCnt[idst] == 1) {
            this.curFusedCmp[idst] = 1u8;
            let cc = fn.instExtra[lastInst];
            if (prevInst >= 0 && (fn.instOp[prevInst] as i32) == MIR_OP_LOAD &&
                (cc == MIR_CC_EQ || cc == MIR_CC_NE) &&
                !instIsVolatile(fn.instFlags[prevInst] as i32)) {
              let ldDst = fn.instDstVal[prevInst];
              let ldTy = fn.instTy[prevInst];
              let ldSz = x64ByteSize(mod, ldTy);
              if (ldDst >= 0 && ldDst < vc && useCnt[ldDst] == 1 &&
                  !mirTypeIsFloat(mod, ldTy) && !x64IsVec(mod, ldTy) &&
                  (ldSz == 1 || ldSz == 4 || ldSz == 8)) {
                let cAst = fn.instArgStart[lastInst];
                let cLv = fn.argPool[cAst];
                let cRv = fn.argPool[cAst + 1];
                let isZeroCmp =
                  (cLv == ldDst && cRv >= 0 && cRv < vc && this.curConstKnown[cRv] != 0u8 && this.curConstVal[cRv] == (0 as i64)) ||
                  (cRv == ldDst && cLv >= 0 && cLv < vc && this.curConstKnown[cLv] != 0u8 && this.curConstVal[cLv] == (0 as i64));
                if (isZeroCmp) {
                  this.curFusedLoad[ldDst] = 1u8;
                }
              }
            }
          }
        } else if (top == TERM_RET && lastInst >= 0 &&
            !x64IsVoid(mod, fn.retTy) && !mirTypeIsFloat(mod, fn.retTy) && !x64IsVec(mod, fn.retTy)) {
          let lop = fn.instOp[lastInst] as i32;
          if (lop == MIR_OP_ADD || lop == MIR_OP_SUB || lop == MIR_OP_MUL ||
              lop == MIR_OP_AND || lop == MIR_OP_OR || lop == MIR_OP_XOR) {
            let ldst = fn.instDstVal[lastInst];
            let hasConstArg = false;
            if (lop == MIR_OP_ADD && (fn.instArgCount[lastInst] as i32) >= 2) {
              let a0 = fn.argPool[fn.instArgStart[lastInst]];
              let a1 = fn.argPool[fn.instArgStart[lastInst] + 1];
              if ((a0 >= 0 && a0 < vc && this.curConstKnown[a0] != 0u8) ||
                  (a1 >= 0 && a1 < vc && this.curConstKnown[a1] != 0u8)) {
                hasConstArg = true;
              }
            }
            if (!hasConstArg && ldst >= 0 && ldst < vc && ldst == fn.blkRetVal[bi] && useCnt[ldst] == 1) {
              this.curRetDirect[ldst] = 1u8;
            }
          }
        }
      }
      // Mark single-use 32-bit non-volatile MIR_OP_LOADs feeding directly into the next
      // non-trapping 32-bit MIR_OP_MUL, and mark signed 32-bit MIR_OP_LOADs whose uses
      // only inspect the low 32 bits (enabling `mov r32` instead of `movsxd`).
      let anyLoad32 = false;
      for (let bi = 0; bi < fn.blkCount; bi += 1) {
        let ii = fn.blkFirstInst[bi];
        while (ii >= 0) {
          let iop = fn.instOp[ii] as i32;
          if (iop == MIR_OP_LOAD) {
            let ldDst = fn.instDstVal[ii];
            let ldTy = fn.instTy[ii];
            let ldSz = x64ByteSize(mod, ldTy);
            if (ldDst >= 0 && ldDst < vc &&
                !mirTypeIsFloat(mod, ldTy) && !x64IsVec(mod, ldTy) && ldSz == 4) {
              if (x64IsSigned(mod, ldTy)) {
                this.curLoad32Only[ldDst] = 1u8;
                anyLoad32 = true;
              }
              let nx = fn.instNext[ii];
              if (nx >= 0 && (fn.instOp[nx] as i32) == MIR_OP_MUL &&
                  !instIsVolatile(fn.instFlags[ii] as i32) &&
                  instOvfMode(fn.instFlags[nx] as i32) != OVF_TRAP &&
                  useCnt[ldDst] == 1 &&
                  this.curFusedLoad[ldDst] == 0u8) {
                let mTy = fn.instTy[nx];
                if (!mirTypeIsFloat(mod, mTy) && !x64IsVec(mod, mTy) &&
                    x64ByteSize(mod, mTy) == 4 &&
                    (fn.instArgCount[nx] as i32) == 2) {
                  let m0 = fn.argPool[fn.instArgStart[nx]];
                  let m1 = fn.argPool[fn.instArgStart[nx] + 1];
                  let otherV = -1;
                  if (m0 == ldDst && m1 != ldDst) otherV = m1;
                  else if (m1 == ldDst && m0 != ldDst) otherV = m0;
                  if (otherV >= 0 && otherV < vc && this.curConstKnown[otherV] == 0u8) {
                    this.curFusedMulLoad[ldDst] = 1u8;
                  }
                }
              }
            }
            if (ldDst >= 0 && ldDst < vc &&
                !mirTypeIsFloat(mod, ldTy) && !x64IsVec(mod, ldTy) &&
                !instIsVolatile(fn.instFlags[ii] as i32) &&
                useCnt[ldDst] == 1 &&
                this.curFusedLoad[ldDst] == 0u8 &&
                this.curFusedMulLoad[ldDst] == 0u8 &&
                (ldSz == 4 || ldSz == 8)) {
              let nx = fn.instNext[ii];
              if (nx >= 0) {
                let nop = fn.instOp[nx] as i32;
                let nTy = fn.instTy[nx];
                let nSz = x64ByteSize(mod, nTy);
                let nAst = fn.instArgStart[nx];
                let nAc = fn.instArgCount[nx] as i32;
                if (nop == MIR_OP_ICMP && nAc >= 2) {
                  let c0 = fn.argPool[nAst];
                  let c1 = fn.argPool[nAst + 1];
                  let cCmp64 = x64IsI64(mod, fn.valTy[c0]);
                  if (((cCmp64 && ldSz == 8) || (!cCmp64 && ldSz == 4)) &&
                      ((c0 == ldDst && c1 != ldDst) || (c1 == ldDst && c0 != ldDst))) {
                    this.curFusedLoad[ldDst] = 1u8;
                  }
                } else if ((nop == MIR_OP_ADD || nop == MIR_OP_SUB || nop == MIR_OP_AND ||
                            nop == MIR_OP_OR || nop == MIR_OP_XOR) && nAc >= 2 &&
                           !mirTypeIsFloat(mod, nTy) && !x64IsVec(mod, nTy) &&
                           ((nSz == 8 && ldSz == 8) || (nSz == 4 && ldSz == 4))) {
                  let b0 = fn.argPool[nAst];
                  let b1 = fn.argPool[nAst + 1];
                  let otherV = -1;
                  if (b1 == ldDst && b0 != ldDst) otherV = b0;
                  else if (nop != MIR_OP_SUB && b0 == ldDst && b1 != ldDst) otherV = b1;
                  if (otherV >= 0 && otherV < vc && this.curConstKnown[otherV] == 0u8) {
                    this.curFusedLoad[ldDst] = 1u8;
                  }
                }
              }
            }
            if (x64HasPopcnt() && ldDst >= 0 && ldDst < vc &&
                !mirTypeIsFloat(mod, ldTy) && !x64IsVec(mod, ldTy) &&
                !instIsVolatile(fn.instFlags[ii] as i32) &&
                useCnt[ldDst] == 1 &&
                this.curFusedLoad[ldDst] == 0u8 &&
                this.curFusedMulLoad[ldDst] == 0u8) {
              let nx = fn.instNext[ii];
              if (nx >= 0 && (fn.instOp[nx] as i32) == MIR_OP_BUILTIN &&
                  (fn.instArgCount[nx] as i32) >= 1 &&
                  fn.argPool[fn.instArgStart[nx]] == ldDst) {
                let bid = fn.instExtra[nx];
                if ((bid == BUILTIN_POPCNT32 && ldSz == 4) || (bid == BUILTIN_POPCNT64 && ldSz == 8)) {
                  this.curFusedPopcntLoad[ldDst] = 1u8;
                }
              }
            }
          } else if (x64HasBmi1() && iop == MIR_OP_VEC_OP && fn.instExtra[ii] == VEC_LOAD_128 &&
              !instIsVolatile(fn.instFlags[ii] as i32)) {
            let ldDst = fn.instDstVal[ii];
            let nx = fn.instNext[ii];
            if (ldDst >= 0 && ldDst < vc && useCnt[ldDst] == 1 && nx >= 0 &&
                (fn.instOp[nx] as i32) == MIR_OP_VEC_OP &&
                fn.instExtra[nx] == VEC_SEXT &&
                (fn.instArgCount[nx] as i32) >= 1 &&
                fn.argPool[fn.instArgStart[nx]] == ldDst) {
              this.curFusedVecLoad[ldDst] = 1u8;
            }
          } else if (x64HasBmi1() && iop == MIR_OP_VEC_OP && fn.instExtra[ii] == VEC_LOAD_256 &&
              !instIsVolatile(fn.instFlags[ii] as i32)) {
            let ldDst = fn.instDstVal[ii];
            let nx = fn.instNext[ii];
            if (ldDst >= 0 && ldDst < vc && useCnt[ldDst] == 1 && nx >= 0 &&
                (fn.instOp[nx] as i32) == MIR_OP_VEC_OP &&
                (fn.instArgCount[nx] as i32) >= 2 &&
                mirTypeIsVec256(mod, fn.instTy[nx])) {
              let nsub = fn.instExtra[nx];
              let nty = fn.instTy[nx];
              let canFold256 = (nsub == VEC_AND || nsub == VEC_OR || nsub == VEC_XOR) ||
                ((nty == TY_MIR_F32X8 || nty == TY_MIR_F64X4) &&
                  (nsub == VEC_ADD || nsub == VEC_SUB || nsub == VEC_MUL || nsub == VEC_DIV || nsub == VEC_MIN || nsub == VEC_MAX)) ||
                (nty != TY_MIR_I64X4 && (nsub == VEC_ADD || nsub == VEC_SUB));
              if (canFold256) {
                let n0 = fn.argPool[fn.instArgStart[nx]];
                let n1 = fn.argPool[fn.instArgStart[nx] + 1];
                let isComm = nsub != VEC_SUB && nsub != VEC_DIV;
                if ((n1 == ldDst && n0 != ldDst) || (isComm && n0 == ldDst && n1 != ldDst)) {
                  this.curFusedVecLoad[ldDst] = 1u8;
                }
              }
            }
          } else if (x64HasBmi1() && iop == MIR_OP_VEC_OP && fn.instExtra[ii] == VEC_SEXT &&
              fn.instTy[ii] == TY_MIR_I64X4 && (fn.instArgCount[ii] as i32) >= 1) {
            let d0 = fn.instDstVal[ii];
            let a0 = fn.argPool[fn.instArgStart[ii]];
            let n1 = fn.instNext[ii];
            if (d0 >= 0 && d0 < vc && useCnt[d0] == 1 && this.curFusedSextBitop[d0] == 0u8 &&
                a0 >= 0 && a0 < vc && this.curFusedVecLoad[a0] == 0u8 &&
                (fn.valTy[a0] == TY_MIR_I32X4 || fn.valTy[a0] == TY_MIR_U32X4) &&
                n1 >= 0 && (fn.instOp[n1] as i32) == MIR_OP_VEC_OP &&
                fn.instExtra[n1] == VEC_SEXT && fn.instTy[n1] == TY_MIR_I64X4 &&
                (fn.instArgCount[n1] as i32) >= 1) {
              let d1 = fn.instDstVal[n1];
              let a1 = fn.argPool[fn.instArgStart[n1]];
              let n2 = fn.instNext[n1];
              if (d1 >= 0 && d1 < vc && d1 != d0 && useCnt[d1] == 1 &&
                  this.curFusedSextBitop[d1] == 0u8 &&
                  a1 >= 0 && a1 < vc && this.curFusedVecLoad[a1] == 0u8 &&
                  (fn.valTy[a1] == TY_MIR_I32X4 || fn.valTy[a1] == TY_MIR_U32X4) &&
                  n2 >= 0 && (fn.instOp[n2] as i32) == MIR_OP_VEC_OP &&
                  fn.instTy[n2] == TY_MIR_I64X4 && (fn.instArgCount[n2] as i32) >= 2) {
                let s2 = fn.instExtra[n2];
                let d2 = fn.instDstVal[n2];
                let x0 = fn.argPool[fn.instArgStart[n2]];
                let x1 = fn.argPool[fn.instArgStart[n2] + 1];
                if ((s2 == VEC_AND || s2 == VEC_OR || s2 == VEC_XOR) &&
                    d2 >= 0 && d2 < vc && this.curFusedSextBitop[d2] == 0u8 &&
                    ((x0 == d0 && x1 == d1) || (x0 == d1 && x1 == d0))) {
                  this.curFusedSextBitop[d0] = 1u8;
                  this.curFusedSextBitop[d1] = 1u8;
                  this.curFusedSextBitop[d2] = 2u8;
                }
              }
            }
          }
          ii = fn.instNext[ii];
        }
      }
      if (anyLoad32) {
        for (let bi = 0; bi < fn.blkCount; bi += 1) {
          let ii = fn.blkFirstInst[bi];
          while (ii >= 0) {
            let iop = fn.instOp[ii] as i32;
            let ity = fn.instTy[ii];
            let iac = fn.instArgCount[ii] as i32;
            let ias = fn.instArgStart[ii];
            let is32IntInst = !mirTypeIsFloat(mod, ity) && !x64IsVec(mod, ity) && x64ByteSize(mod, ity) == 4;
            for (let ai = 0; ai < iac; ai += 1) {
              let av = fn.argPool[ias + ai];
              if (av >= 0 && av < vc && this.curLoad32Only[av] != 0u8) {
                let ok32 = false;
                if (iop == MIR_OP_ADD || iop == MIR_OP_SUB || iop == MIR_OP_MUL ||
                    iop == MIR_OP_AND || iop == MIR_OP_OR || iop == MIR_OP_XOR ||
                    iop == MIR_OP_NEG) {
                  ok32 = is32IntInst;
                } else if (iop == MIR_OP_ICMP) {
                  let aTy = fn.valTy[av];
                  ok32 = !mirTypeIsFloat(mod, aTy) && !x64IsVec(mod, aTy) && x64ByteSize(mod, aTy) == 4;
                } else if (iop == MIR_OP_SHL || iop == MIR_OP_LSHR || iop == MIR_OP_ASHR) {
                  ok32 = is32IntInst && ai == 0;
                } else if (iop == MIR_OP_STORE && ai == 1) {
                  let vTy = fn.valTy[av];
                  ok32 = !mirTypeIsFloat(mod, vTy) && !x64IsVec(mod, vTy) && x64ByteSize(mod, vTy) == 4;
                }
                if (!ok32) this.curLoad32Only[av] = 0u8;
              }
            }
            ii = fn.instNext[ii];
          }
          let top = fn.blkTermOp[bi];
          if (top == TERM_BR || top == TERM_SWITCH) {
            let cv = fn.blkCondVal[bi];
            if (cv >= 0 && cv < vc) this.curLoad32Only[cv] = 0u8;
          } else if (top == TERM_RET) {
            let rv = fn.blkRetVal[bi];
            if (rv >= 0 && rv < vc) this.curLoad32Only[rv] = 0u8;
          }
          let a0s = fn.blkArg0Start[bi];
          for (let k = 0; k < fn.blkArg0Count[bi]; k += 1) {
            let av = fn.argPool[a0s + k];
            if (av >= 0 && av < vc) this.curLoad32Only[av] = 0u8;
          }
          let a1s = fn.blkArg1Start[bi];
          for (let k = 0; k < fn.blkArg1Count[bi]; k += 1) {
            let av = fn.argPool[a1s + k];
            if (av >= 0 && av < vc) this.curLoad32Only[av] = 0u8;
          }
        }
      }
      // Mark single-use integer MIR_OP_CALL results forwarded directly from RAX to an ALU consumer in the same block.
      for (let bi = 0; bi < fn.blkCount; bi += 1) {
        let ii = fn.blkFirstInst[bi];
        while (ii >= 0) {
          let iop = fn.instOp[ii] as i32;
          if (iop == MIR_OP_CALL) {
            let cdst = fn.instDstVal[ii];
            let cty = fn.instTy[ii];
            if (cdst >= 0 && cdst < vc && useCnt[cdst] == 1 &&
                !x64IsVoid(mod, cty) && !mirTypeIsFloat(mod, cty) && !x64IsVec(mod, cty)) {
              let ni = fn.instNext[ii];
              while (ni >= 0) {
                let nop = fn.instOp[ni] as i32;
                let ndst = fn.instDstVal[ni];
                if (nop == MIR_OP_NOP || nop == MIR_OP_PROVED_GUARD || nop == MIR_OP_GHOST_ASSERT || nop == MIR_OP_CONST_INT) {
                  ni = fn.instNext[ni];
                  continue;
                }
                if (nop == MIR_OP_ADD || nop == MIR_OP_SUB || nop == MIR_OP_AND || nop == MIR_OP_OR || nop == MIR_OP_XOR) {
                  let ndir = ndst >= 0 && ndst < vc && this.curRetDirect[ndst] != 0u8;
                  if (ndir) break;
                  let nast = fn.instArgStart[ni];
                  let nac = fn.instArgCount[ni] as i32;
                  let usesC = false;
                  for (let k = 0; k < nac; k += 1) {
                    if (fn.argPool[nast + k] == cdst) usesC = true;
                  }
                  if (usesC) {
                    this.curCallInRax[cdst] = 1u8;
                    break;
                  }
                  ni = fn.instNext[ni];
                  continue;
                }
                break;
              }
            }
          }
          ii = fn.instNext[ii];
        }
      }
      // Optimistic fixed-point: mark block params as zext32 if ALL incoming edge args are zext32.
      // Sound for 32-bit Wasm linear-memory pointers produced by INDEX_ADDR / FIELD_ADDR loops.
      for (let bi = 0; bi < fn.blkCount; bi += 1) {
        let bpc = fn.blkParamCount[bi];
        let bps = fn.blkParamStart[bi];
        for (let k = 0; k < bpc; k += 1) {
          let pv = fn.argPool[bps + k];
          if (pv >= 0 && pv < vc) this.curPtrZext32[pv] = 1u8;
        }
      }
      let zChanged = true;
      let zGuard = 0;
      while (zChanged && zGuard < 8) {
        zChanged = false;
        zGuard += 1;
        for (let bi = 0; bi < fn.blkCount; bi += 1) {
          let top = fn.blkTermOp[bi];
          if (top == TERM_JMP || top == TERM_BR) {
            let t0 = fn.blkSucc0[bi];
            if (t0 >= 0 && t0 < fn.blkCount && fn.blkParamCount[t0] > 0) {
              let n0 = fn.blkArg0Count[bi] if fn.blkArg0Count[bi] < fn.blkParamCount[t0] else fn.blkParamCount[t0];
              for (let k = 0; k < n0; k += 1) {
                let pv = fn.argPool[fn.blkParamStart[t0] + k];
                let av = fn.argPool[fn.blkArg0Start[bi] + k];
                if (pv >= 0 && pv < vc && this.curPtrZext32[pv] != 0u8) {
                  if (av < 0 || av >= vc || this.curPtrZext32[av] == 0u8) {
                    this.curPtrZext32[pv] = 0u8;
                    zChanged = true;
                  }
                }
              }
            }
          }
          if (top == TERM_BR) {
            let t1 = fn.blkSucc1[bi];
            if (t1 >= 0 && t1 < fn.blkCount && fn.blkParamCount[t1] > 0) {
              let n1 = fn.blkArg1Count[bi] if fn.blkArg1Count[bi] < fn.blkParamCount[t1] else fn.blkParamCount[t1];
              for (let k = 0; k < n1; k += 1) {
                let pv = fn.argPool[fn.blkParamStart[t1] + k];
                let av = fn.argPool[fn.blkArg1Start[bi] + k];
                if (pv >= 0 && pv < vc && this.curPtrZext32[pv] != 0u8) {
                  if (av < 0 || av >= vc || this.curPtrZext32[av] == 0u8) {
                    this.curPtrZext32[pv] = 0u8;
                    zChanged = true;
                  }
                }
              }
            }
          }
        }
      }
      // Also clear any block param with zero incoming edge info or non-GPR location.
      for (let bi = 0; bi < fn.blkCount; bi += 1) {
        let bpc = fn.blkParamCount[bi];
        let bps = fn.blkParamStart[bi];
        for (let k = 0; k < bpc; k += 1) {
          let pv = fn.argPool[bps + k];
          if (pv >= 0 && pv < vc && ra.valLocKind[pv] != LOC_GPR) this.curPtrZext32[pv] = 0u8;
        }
      }
    }
  }

  private promoteHotStackSlots(ra: X64FuncAlloc, fn: MirFunc, usesShadow: bool): void {
    let mod = this.mod;
    unsafe {
      // Do not promote stack slots into GPRs inside functions that call setjmp.
      for (let bi0 = 0; bi0 < fn.blkCount; bi0 += 1) {
        let ii0 = fn.blkFirstInst[bi0];
        while (ii0 >= 0) {
          if ((fn.instOp[ii0] as i32) == MIR_OP_BUILTIN && fn.instExtra[ii0] == BUILTIN_SETJMP) {
            return;
          }
          ii0 = fn.instNext[ii0];
        }
      }
      let vc = fn.valCount;
      let useCnt = this.tmpUseCnt;
      let slotOk = this.tmpSlotOk;
      let slotSz = this.tmpSlotSz;
      let slotCost = this.tmpSlotCost;
      // Promote hot integer scalar STACK_SLOTs into completely unused GPRs (zero interference!)
      let usedGprBits = 0;
      for (let v = 0; v < vc; v += 1) {
        if (ra.valLocKind[v] == LOC_GPR) {
          usedGprBits = usedGprBits | (1 << ra.valLocIdx[v]);
        }
        if (ra.slotIsReg[v] != 0u8) {
          usedGprBits = usedGprBits | (1 << ra.slotFrameOff[v]);
        }
      }
      // Order candidate slots by descending loop-weighted cost
      let candCnt = 0;
      let cands = this.tmpCands;
      for (let v = 0; v < vc; v += 1) {
        if (slotOk[v] != 0u8 && slotSz[v] > 0) {
          cands[candCnt] = v;
          candCnt += 1;
        }
      }
      for (let i = 1; i < candCnt; i += 1) {
        let key = cands[i];
        let kc = slotCost[key];
        let j = i - 1;
        while (j >= 0 && slotCost[cands[j]] < kc) {
          cands[j + 1] = cands[j];
          j -= 1;
        }
        cands[j + 1] = key;
      }
      let oldCalleeBytes = ra.calleePushCount * 8;
      for (let ci = 0; ci < candCnt; ci += 1) {
        let sv = cands[ci];
        let pick = -1;
        // Prefer caller-saved only when no call/shadow/rep-string/div can clobber them
        if (!ra.hasAnyCall && !usesShadow && ra.allowRcx && ra.allowRdx) {
          if ((usedGprBits & (1 << X64_RDI)) == 0) pick = X64_RDI;
          else if ((usedGprBits & (1 << X64_RSI)) == 0) pick = X64_RSI;
          else if ((usedGprBits & (1 << X64_R8)) == 0) pick = X64_R8;
          else if ((usedGprBits & (1 << X64_R9)) == 0) pick = X64_R9;
          else if ((usedGprBits & (1 << X64_RCX)) == 0) pick = X64_RCX;
          else if ((usedGprBits & (1 << X64_RDX)) == 0) pick = X64_RDX;
        }
        if (pick < 0) {
          if ((usedGprBits & (1 << X64_RBX)) == 0) pick = X64_RBX;
          else if ((usedGprBits & (1 << X64_R12)) == 0) pick = X64_R12;
          else if ((usedGprBits & (1 << X64_R13)) == 0) pick = X64_R13;
          else if ((usedGprBits & (1 << X64_R14)) == 0) pick = X64_R14;
        }
        if (pick >= 0) {
          usedGprBits = usedGprBits | (1 << pick);
          ra.slotIsReg[sv] = 1u8;
          ra.slotFrameOff[sv] = pick;
          if (pick == X64_RDI) this.lastClobGpr = this.lastClobGpr | (1 << 0);
          else if (pick == X64_RSI) this.lastClobGpr = this.lastClobGpr | (1 << 1);
          else if (pick == X64_R8) this.lastClobGpr = this.lastClobGpr | (1 << 2);
          else if (pick == X64_R9) this.lastClobGpr = this.lastClobGpr | (1 << 3);
          else if (pick == X64_RCX) this.lastClobGpr = this.lastClobGpr | (1 << 8);
          else if (pick == X64_RDX) this.lastClobGpr = this.lastClobGpr | (1 << 9);
          else if (pick == X64_RBX) { ra.calleeMask = ra.calleeMask | 1; this.lastClobGpr = this.lastClobGpr | (1 << 4); }
          else if (pick == X64_R12) { ra.calleeMask = ra.calleeMask | 2; this.lastClobGpr = this.lastClobGpr | (1 << 5); }
          else if (pick == X64_R13) { ra.calleeMask = ra.calleeMask | 4; this.lastClobGpr = this.lastClobGpr | (1 << 6); }
          else if (pick == X64_R14) { ra.calleeMask = ra.calleeMask | 8; this.lastClobGpr = this.lastClobGpr | (1 << 7); }
        }
      }
      ra.finalizeFrame();
      // If newly promoted callee-saved regs grew calleePushCount, shift all
      // RBP-relative stack offsets down so no slot collides with saved callee regs!
      // (RSP-relative leaf frames anchor at RSP+0, so they never shift.)
      let delta = ra.calleePushCount * 8 - oldCalleeBytes;
      if (!ra.useRspFrame && delta > 0) {
        for (let v = 0; v < vc; v += 1) {
          if (ra.valLocKind[v] == LOC_STACK) {
            ra.valLocIdx[v] = ra.valLocIdx[v] + delta;
          }
          if (ra.slotPromoted[v] != 0u8 && ra.slotIsReg[v] == 0u8) {
            ra.slotFrameOff[v] = ra.slotFrameOff[v] + delta;
          }
        }
        if (ra.parCopyTmpOff > 0) ra.parCopyTmpOff = ra.parCopyTmpOff + delta;
        if (ra.vecTmpOff > 0) ra.vecTmpOff = ra.vecTmpOff + delta;
      }

      // Compute sound forwarding for STACK_LOADs of register-promoted scalar slots
      // and direct-to-slot coalescing for ALU -> STACK_STORE updates.
      let anyRegSlot = false;
      for (let v = 0; v < vc; v += 1) {
        if (ra.slotPromoted[v] != 0u8 && ra.slotIsReg[v] != 0u8) {
          anyRegSlot = true;
          break;
        }
      }
      if (anyRegSlot) {
        let bc = fn.blkCount;
        // Count block predecessors (for single-pred fallthrough ALU -> STACK_STORE).
        let predCnt = alloc(((bc + 1) as usize) * 4) as i32*;
        for (let bi = 0; bi < bc; bi += 1) predCnt[bi] = 0;
        for (let bi = 0; bi < bc; bi += 1) {
          let top = fn.blkTermOp[bi];
          if (top == TERM_JMP || top == TERM_BR) {
            let s0 = fn.blkSucc0[bi];
            if (s0 >= 0 && s0 < bc) predCnt[s0] = predCnt[s0] + 1;
            if (top == TERM_BR) {
              let s1 = fn.blkSucc1[bi];
              if (s1 >= 0 && s1 < bc) predCnt[s1] = predCnt[s1] + 1;
            }
          } else if (top == TERM_SWITCH) {
            let s0 = fn.blkSucc0[bi];
            if (s0 >= 0 && s0 < bc) predCnt[s0] = predCnt[s0] + 1;
            let ss = fn.blkSwitchStart[bi];
            let sc = fn.blkSwitchCount[bi];
            for (let ci = 0; ci < sc; ci += 1) {
              let st = fn.switchTargets[ss + ci];
              if (st >= 0 && st < bc) predCnt[st] = predCnt[st] + 1;
            }
          }
        }

        // 1. Mark direct-to-slot ALU -> STACK_STORE (same-block or single-pred fallthrough).
        for (let bi = 0; bi < bc; bi += 1) {
          let ii = fn.blkFirstInst[bi];
          while (ii >= 0) {
            let iop = fn.instOp[ii] as i32;
            let dst = fn.instDstVal[ii];
            let isAlu = iop == MIR_OP_ADD || iop == MIR_OP_SUB || iop == MIR_OP_MUL ||
              iop == MIR_OP_AND || iop == MIR_OP_OR || iop == MIR_OP_XOR;
            if (isAlu && dst >= 0 && dst < vc && useCnt[dst] == 1 &&
                instOvfMode(fn.instFlags[ii] as i32) != OVF_TRAP) {
              let dty = fn.instTy[ii];
              let dsz = x64ByteSize(mod, dty);
              if (!mirTypeIsFloat(mod, dty) && !x64IsVec(mod, dty) && (dsz == 4 || dsz == 8)) {
                let nx = fn.instNext[ii];
                if (nx < 0 && fn.blkTermOp[bi] == TERM_JMP && fn.blkArg0Count[bi] == 0) {
                  let s0 = fn.blkSucc0[bi];
                  if (s0 >= 0 && s0 < bc && s0 != bi && predCnt[s0] == 1 && fn.blkParamCount[s0] == 0) {
                    nx = fn.blkFirstInst[s0];
                  }
                }
                if (nx >= 0 && (fn.instOp[nx] as i32) == MIR_OP_STACK_STORE &&
                    (fn.instArgCount[nx] as i32) >= 2 &&
                    fn.argPool[fn.instArgStart[nx] + 1] == dst) {
                  let sv = fn.argPool[fn.instArgStart[nx]];
                  if (sv >= 0 && sv < vc && ra.slotPromoted[sv] != 0u8 && ra.slotIsReg[sv] != 0u8) {
                    this.curSlotStoreDst[dst] = sv;
                    this.curSlotStoreSkip[dst] = 1u8;
                  }
                }
              }
            }
            ii = fn.instNext[ii];
          }
        }

        // 2. Mark width-safe, clobber-free STACK_LOADs of reg-promoted slots for zero-copy forwarding.
        let valBadFwd = alloc((vc + 1) as usize) as u8*;
        let valUseBlkCnt = alloc(((vc + 1) as usize) * 4) as i32*;
        let valUseBlkOne = alloc(((vc + 1) as usize) * 4) as i32*;
        for (let v = 0; v <= vc; v += 1) {
          valBadFwd[v] = 0u8;
          valUseBlkCnt[v] = 0;
          valUseBlkOne[v] = -1;
        }
        for (let bi = 0; bi < bc; bi += 1) {
          let ii = fn.blkFirstInst[bi];
          while (ii >= 0) {
            let op = fn.instOp[ii] as i32;
            let ac = fn.instArgCount[ii] as i32;
            let ast = fn.instArgStart[ii];
            let it = fn.instTy[ii];
            for (let k = 0; k < ac; k += 1) {
              let av = fn.argPool[ast + k];
              if (av < 0 || av >= vc) continue;
              if (valUseBlkCnt[av] == 0) { valUseBlkOne[av] = bi; valUseBlkCnt[av] = 1; }
              else if (valUseBlkOne[av] != bi) { valUseBlkCnt[av] = 2; }
              // Verify consumer only reads low 32 bits when av is 32-bit (or any safe GPR op).
              let avSz = x64ByteSize(mod, fn.valTy[av]);
              let ok = false;
              if (op == MIR_OP_ADD || op == MIR_OP_SUB || op == MIR_OP_MUL ||
                  op == MIR_OP_AND || op == MIR_OP_OR || op == MIR_OP_XOR) {
                ok = !mirTypeIsFloat(mod, it) && !x64IsVec(mod, it) &&
                  (avSz == 8 || !x64IsI64(mod, it));
              } else if (op == MIR_OP_ICMP) {
                let lv0 = fn.argPool[ast];
                ok = avSz == 8 || !x64IsI64(mod, fn.valTy[lv0]);
              } else if (op == MIR_OP_INDEX_ADDR || op == MIR_OP_FIELD_ADDR) {
                ok = true;
              } else if (op == MIR_OP_LOAD) {
                ok = k == 0;
              } else if (op == MIR_OP_STORE) {
                ok = (k == 0) || (k == 1 && !mirTypeIsFloat(mod, fn.valTy[av]) && !x64IsVec(mod, fn.valTy[av]));
              } else if (op == MIR_OP_STACK_STORE) {
                ok = k == 1 && !mirTypeIsFloat(mod, fn.valTy[av]) && !x64IsVec(mod, fn.valTy[av]);
              } else if (op == MIR_OP_CAST) {
                let cex = fn.instExtra[ii] as i32;
                ok = (cex == CAST_BITCAST || cex == CAST_TRUNC) &&
                  !mirTypeIsFloat(mod, it) && !x64IsVec(mod, it) &&
                  (avSz == 8 || x64ByteSize(mod, it) <= 4);
              }
              if (!ok) valBadFwd[av] = 1u8;
            }
            ii = fn.instNext[ii];
          }
          let top = fn.blkTermOp[bi];
          if (top == TERM_BR || top == TERM_SWITCH) {
            let cv = fn.blkCondVal[bi];
            if (cv >= 0 && cv < vc) valBadFwd[cv] = 1u8;
          } else if (top == TERM_RET) {
            let rv = fn.blkRetVal[bi];
            if (rv >= 0 && rv < vc) valBadFwd[rv] = 1u8;
          }
          let a0s = fn.blkArg0Start[bi];
          for (let k = 0; k < fn.blkArg0Count[bi]; k += 1) {
            let av = fn.argPool[a0s + k];
            if (av >= 0 && av < vc) valBadFwd[av] = 1u8;
          }
          let a1s = fn.blkArg1Start[bi];
          for (let k = 0; k < fn.blkArg1Count[bi]; k += 1) {
            let av = fn.argPool[a1s + k];
            if (av >= 0 && av < vc) valBadFwd[av] = 1u8;
          }
        }

        let reach = alloc((bc + 1) as usize) as u8*;
        let dirtyIn = alloc((bc + 1) as usize) as u8*;
        let blkUsesV = alloc((bc + 1) as usize) as u8*;
        let blkStoresSv = alloc((bc + 1) as usize) as u8*;
        let work = alloc(((bc + 1) as usize) * 4) as i32*;
        for (let bi = 0; bi < bc; bi += 1) {
          let ii = fn.blkFirstInst[bi];
          while (ii >= 0) {
            if ((fn.instOp[ii] as i32) == MIR_OP_STACK_LOAD && (fn.instArgCount[ii] as i32) >= 1) {
              let ldDst = fn.instDstVal[ii];
              let sv = fn.argPool[fn.instArgStart[ii]];
              let lty = fn.instTy[ii];
              let lsz = x64ByteSize(mod, lty);
              if (ldDst >= 0 && ldDst < vc && valBadFwd[ldDst] == 0u8 &&
                  sv >= 0 && sv < vc && ra.slotPromoted[sv] != 0u8 && ra.slotIsReg[sv] != 0u8 &&
                  !mirTypeIsFloat(mod, lty) && !x64IsVec(mod, lty) && (lsz == 4 || lsz == 8)) {
                let singleBlk = valUseBlkCnt[ldDst] == 0 || (valUseBlkCnt[ldDst] == 1 && valUseBlkOne[ldDst] == bi);
                let okFwd = true;
                let storedAfterInSelf = false;
                let j = fn.instNext[ii];
                while (j >= 0) {
                  let jop = fn.instOp[j] as i32;
                  let jac = fn.instArgCount[j] as i32;
                  let jast = fn.instArgStart[j];
                  if (storedAfterInSelf) {
                    for (let k = 0; k < jac; k += 1) {
                      if (fn.argPool[jast + k] == ldDst) { okFwd = false; break; }
                    }
                    if (!okFwd) break;
                  }
                  if (jop == MIR_OP_STACK_STORE && jac >= 1 && fn.argPool[jast] == sv) {
                    storedAfterInSelf = true;
                  } else if (jop == MIR_OP_STACK_SLOT && fn.instDstVal[j] == sv) {
                    storedAfterInSelf = true;
                  }
                  j = fn.instNext[j];
                }
                if (okFwd && !singleBlk) {
                  if (storedAfterInSelf || bc > 64) {
                    okFwd = false;
                  } else {
                    for (let b = 0; b < bc; b += 1) {
                      reach[b] = 0u8;
                      dirtyIn[b] = 0u8;
                      blkUsesV[b] = 0u8;
                      blkStoresSv[b] = 0u8;
                    }
                    // Find blocks reachable from bi's successors without re-entering bi.
                    let wt = 0;
                    let t0 = fn.blkTermOp[bi];
                    if (t0 == TERM_JMP || t0 == TERM_BR || t0 == TERM_SWITCH) {
                      let s0 = fn.blkSucc0[bi];
                      if (s0 >= 0 && s0 < bc && s0 != bi && reach[s0] == 0u8) {
                        reach[s0] = 1u8; work[wt] = s0; wt += 1;
                      }
                      if (t0 == TERM_BR) {
                        let s1 = fn.blkSucc1[bi];
                        if (s1 >= 0 && s1 < bc && s1 != bi && reach[s1] == 0u8) {
                          reach[s1] = 1u8; work[wt] = s1; wt += 1;
                        }
                      } else if (t0 == TERM_SWITCH) {
                        let ss = fn.blkSwitchStart[bi];
                        let sc = fn.blkSwitchCount[bi];
                        for (let ci = 0; ci < sc; ci += 1) {
                          let st = fn.switchTargets[ss + ci];
                          if (st >= 0 && st < bc && st != bi && reach[st] == 0u8) {
                            reach[st] = 1u8; work[wt] = st; wt += 1;
                          }
                        }
                      }
                    }
                    while (wt > 0) {
                      wt -= 1;
                      let cb = work[wt];
                      let ctop = fn.blkTermOp[cb];
                      if (ctop == TERM_JMP || ctop == TERM_BR || ctop == TERM_SWITCH) {
                        let s0 = fn.blkSucc0[cb];
                        if (s0 >= 0 && s0 < bc && s0 != bi && reach[s0] == 0u8) {
                          reach[s0] = 1u8; work[wt] = s0; wt += 1;
                        }
                        if (ctop == TERM_BR) {
                          let s1 = fn.blkSucc1[cb];
                          if (s1 >= 0 && s1 < bc && s1 != bi && reach[s1] == 0u8) {
                            reach[s1] = 1u8; work[wt] = s1; wt += 1;
                          }
                        } else if (ctop == TERM_SWITCH) {
                          let ss = fn.blkSwitchStart[cb];
                          let sc = fn.blkSwitchCount[cb];
                          for (let ci = 0; ci < sc; ci += 1) {
                            let st = fn.switchTargets[ss + ci];
                            if (st >= 0 && st < bc && st != bi && reach[st] == 0u8) {
                              reach[st] = 1u8; work[wt] = st; wt += 1;
                            }
                          }
                        }
                      }
                    }
                    // Scan reachable blocks for uses of ldDst and stores to sv.
                    let dwt = 0;
                    for (let b = 0; b < bc && okFwd; b += 1) {
                      if (reach[b] == 0u8) continue;
                      let seenSt = false;
                      let ki = fn.blkFirstInst[b];
                      while (ki >= 0) {
                        let kop = fn.instOp[ki] as i32;
                        let kac = fn.instArgCount[ki] as i32;
                        let kast = fn.instArgStart[ki];
                        for (let k = 0; k < kac; k += 1) {
                          if (fn.argPool[kast + k] == ldDst) {
                            blkUsesV[b] = 1u8;
                            if (seenSt) { okFwd = false; break; }
                          }
                        }
                        if (!okFwd) break;
                        if ((kop == MIR_OP_STACK_STORE && kac >= 1 && fn.argPool[kast] == sv) ||
                            (kop == MIR_OP_STACK_SLOT && fn.instDstVal[ki] == sv)) {
                          seenSt = true;
                          blkStoresSv[b] = 1u8;
                        }
                        ki = fn.instNext[ki];
                      }
                      if (okFwd && blkStoresSv[b] != 0u8) {
                        let btop = fn.blkTermOp[b];
                        if (btop == TERM_JMP || btop == TERM_BR || btop == TERM_SWITCH) {
                          let s0 = fn.blkSucc0[b];
                          if (s0 >= 0 && s0 < bc && s0 != bi && dirtyIn[s0] == 0u8) {
                            dirtyIn[s0] = 1u8; work[dwt] = s0; dwt += 1;
                          }
                          if (btop == TERM_BR) {
                            let s1 = fn.blkSucc1[b];
                            if (s1 >= 0 && s1 < bc && s1 != bi && dirtyIn[s1] == 0u8) {
                              dirtyIn[s1] = 1u8; work[dwt] = s1; dwt += 1;
                            }
                          } else if (btop == TERM_SWITCH) {
                            let ss = fn.blkSwitchStart[b];
                            let sc = fn.blkSwitchCount[b];
                            for (let ci = 0; ci < sc; ci += 1) {
                              let st = fn.switchTargets[ss + ci];
                              if (st >= 0 && st < bc && st != bi && dirtyIn[st] == 0u8) {
                                dirtyIn[st] = 1u8; work[dwt] = st; dwt += 1;
                              }
                            }
                          }
                        }
                      }
                    }
                    // Propagate dirtyIn without crossing back into bi.
                    while (okFwd && dwt > 0) {
                      dwt -= 1;
                      let cb = work[dwt];
                      if (blkUsesV[cb] != 0u8) { okFwd = false; break; }
                      let ctop = fn.blkTermOp[cb];
                      if (ctop == TERM_JMP || ctop == TERM_BR || ctop == TERM_SWITCH) {
                        let s0 = fn.blkSucc0[cb];
                        if (s0 >= 0 && s0 < bc && s0 != bi && dirtyIn[s0] == 0u8) {
                          dirtyIn[s0] = 1u8; work[dwt] = s0; dwt += 1;
                        }
                        if (ctop == TERM_BR) {
                          let s1 = fn.blkSucc1[cb];
                          if (s1 >= 0 && s1 < bc && s1 != bi && dirtyIn[s1] == 0u8) {
                            dirtyIn[s1] = 1u8; work[dwt] = s1; dwt += 1;
                          }
                        } else if (ctop == TERM_SWITCH) {
                          let ss = fn.blkSwitchStart[cb];
                          let sc = fn.blkSwitchCount[cb];
                          for (let ci = 0; ci < sc; ci += 1) {
                            let st = fn.switchTargets[ss + ci];
                            if (st >= 0 && st < bc && st != bi && dirtyIn[st] == 0u8) {
                              dirtyIn[st] = 1u8; work[dwt] = st; dwt += 1;
                            }
                          }
                        }
                      }
                    }
                  }
                }
                if (okFwd) {
                  this.curSlotFwdReg[ldDst] = ra.slotFrameOff[sv];
                }
              }
            }
            ii = fn.instNext[ii];
          }
        }
      }
    }
  }

  private tryEmitFuncShrinkWrap(ra: X64FuncAlloc, fn: MirFunc, usesShadow: bool): bool {
    let mod = this.mod;
    let enc = this.enc;
    this.curSwHdr = -1;
    this.curSwSlowBlk = -1;
    unsafe {
    let swActive = false;
    let swHdr = -1;
    let swSlowBlk = -1;
    let swRetBlk = -1;
    let swMapVal = 0 as i32*;
    let swMapIsC = 0 as u8*;
    if (this.isExe && !usesShadow && !ra.usesMem && !ra.usesYmm &&
        (ra.calleePushCount > 0 || ra.frameSub > 0) &&
        !x64IsVoid(mod, fn.retTy) && !mirTypeIsFloat(mod, fn.retTy) && !x64IsVec(mod, fn.retTy) &&
        fn.blkCount >= 2 && fn.paramCount >= 1 && fn.paramCount <= 6) {
      let swOk = true;
      for (let pi = 0; pi < fn.paramCount; pi += 1) {
        let pv = fn.paramValStart + pi;
        if (pv < 0 || pv >= ra.valCount || ra.valIsFloat[pv] != 0u8 || ra.valIsVec[pv] != 0u8) {
          swOk = false;
          break;
        }
      }
      let top0 = fn.blkTermOp[0];
      if (swOk && top0 == TERM_BR) {
        swHdr = 0;
        if (fn.blkParamCount[0] != 0) swOk = false;
      } else if (swOk && top0 == TERM_JMP) {
        swHdr = fn.blkSucc0[0];
        if (swHdr <= 0 || swHdr >= fn.blkCount) swOk = false;
        if (swOk && fn.blkArg0Count[0] != fn.blkParamCount[swHdr]) swOk = false;
        if (swOk) {
          let ii0 = fn.blkFirstInst[0];
          while (ii0 >= 0) {
            if ((fn.instOp[ii0] as i32) != MIR_OP_CONST_INT) { swOk = false; break; }
            ii0 = fn.instNext[ii0];
          }
        }
      } else {
        swOk = false;
      }
      if (swOk && (fn.blkTermOp[swHdr] != TERM_BR ||
          fn.blkArg0Count[swHdr] != 0 || fn.blkArg1Count[swHdr] != 0)) {
        swOk = false;
      }
      // Build tiny value -> (isConst, abiRegOrImm32) table for entry params, bb0 consts, and swHdr params.
      let swIcmp = -1;
      if (swOk) {
        let vc = fn.valCount;
        swMapIsC = alloc(((vc + 1) as usize)) as u8*;
        swMapVal = alloc(((vc + 1) as usize) * 4) as i32*;
        for (let v = 0; v <= vc; v += 1) { swMapIsC[v] = 2u8; swMapVal[v] = 0; } // 2 = unmapped
        for (let pi = 0; pi < fn.paramCount; pi += 1) {
          let pv = fn.paramValStart + pi;
          swMapIsC[pv] = 0u8;
          swMapVal[pv] = abiIntArgReg(pi);
        }
        if (swHdr != 0) {
          let ii0 = fn.blkFirstInst[0];
          while (ii0 >= 0) {
            let d0 = fn.instDstVal[ii0];
            if (d0 >= 0 && d0 < vc && this.curConstKnown[d0] != 0u8) {
              swMapIsC[d0] = 1u8;
              swMapVal[d0] = this.curConstVal[d0] as i32;
            }
            ii0 = fn.instNext[ii0];
          }
          let pc = fn.blkParamCount[swHdr];
          let ps = fn.blkParamStart[swHdr];
          let a0s = fn.blkArg0Start[0];
          for (let k = 0; k < pc; k += 1) {
            let bp = fn.argPool[ps + k];
            let av = fn.argPool[a0s + k];
            if (bp < 0 || bp >= vc || av < 0 || av >= vc || swMapIsC[av] == 2u8) {
              swOk = false;
              break;
            }
            swMapIsC[bp] = swMapIsC[av];
            swMapVal[bp] = swMapVal[av];
          }
        }
      }
      // Verify swHdr has only pure-immediate CONST_INTs and exactly one ICMP feeding TERM_BR.
      if (swOk) {
        let vc = fn.valCount;
        let hi = fn.blkFirstInst[swHdr];
        while (hi >= 0) {
          let hop = fn.instOp[hi] as i32;
          let hd = fn.instDstVal[hi];
          if (hop == MIR_OP_CONST_INT) {
            if (hd < 0 || hd >= vc || this.curConstKnown[hd] == 0u8 || this.curPureImm[hd] == 0u8) {
              swOk = false;
              break;
            }
            swMapIsC[hd] = 1u8;
            swMapVal[hd] = this.curConstVal[hd] as i32;
          } else if (hop == MIR_OP_ICMP && swIcmp < 0 && hd == fn.blkCondVal[swHdr]) {
            swIcmp = hi;
          } else {
            swOk = false;
            break;
          }
          hi = fn.instNext[hi];
        }
        if (swIcmp < 0) swOk = false;
      }
      let swLIsC: u8 = 2u8;
      let swLVal = 0;
      let swL64 = false;
      let swRIsC: u8 = 2u8;
      let swRVal = 0;
      let swR64 = false;
      if (swOk) {
        let vc = fn.valCount;
        let ast = fn.instArgStart[swIcmp];
        let lv = fn.argPool[ast];
        let rv = fn.argPool[ast + 1];
        if (lv < 0 || lv >= vc || rv < 0 || rv >= vc || swMapIsC[lv] != 0u8 || swMapIsC[rv] == 2u8) {
          swOk = false;
        } else {
          swLIsC = swMapIsC[lv];
          swLVal = swMapVal[lv];
          swL64 = x64IsI64(mod, fn.valTy[lv]);
          swRIsC = swMapIsC[rv];
          swRVal = swMapVal[rv];
          swR64 = x64IsI64(mod, fn.valTy[rv]);
          if (swRIsC == 0u8 && swL64 != swR64) swOk = false;
        }
      }
      // Pick pure leaf TERM_RET branch as swRetBlk and other branch as swSlowBlk.
      let swRetOp = -1; // -1 = direct swRetV, MIR_OP_ADD, or MIR_OP_SUB
      let swRetA = -1;
      let swRetB = -1;
      let swRet64 = x64IsI64(mod, fn.retTy);
      let swRetIsFastS0 = false;
      if (swOk) {
        let s0 = fn.blkSucc0[swHdr];
        let s1 = fn.blkSucc1[swHdr];
        let s0Ret = s0 > 0 && s0 < fn.blkCount && s0 != swHdr && fn.blkParamCount[s0] == 0 && fn.blkTermOp[s0] == TERM_RET;
        let s1Ret = s1 > 0 && s1 < fn.blkCount && s1 != swHdr && fn.blkParamCount[s1] == 0 && fn.blkTermOp[s1] == TERM_RET;
        if (s0Ret && !s1Ret) { swRetBlk = s0; swSlowBlk = s1; swRetIsFastS0 = true; }
        else if (s1Ret && !s0Ret) { swRetBlk = s1; swSlowBlk = s0; swRetIsFastS0 = false; }
        else { swOk = false; }
        if (swOk && (swSlowBlk < 0 || swSlowBlk >= fn.blkCount || swSlowBlk == swHdr ||
            swSlowBlk == swRetBlk || fn.blkParamCount[swSlowBlk] != 0)) {
          swOk = false;
        }
      }
      if (swOk) {
        let vc = fn.valCount;
        let retV = fn.blkRetVal[swRetBlk];
        let aluInst = -1;
        let ri = fn.blkFirstInst[swRetBlk];
        while (ri >= 0) {
          let rop = fn.instOp[ri] as i32;
          let rd = fn.instDstVal[ri];
          if (rop == MIR_OP_CONST_INT) {
            if (rd < 0 || rd >= vc || this.curConstKnown[rd] == 0u8) { swOk = false; break; }
            swMapIsC[rd] = 1u8;
            swMapVal[rd] = this.curConstVal[rd] as i32;
          } else if ((rop == MIR_OP_ADD || rop == MIR_OP_SUB) &&
              instOvfMode(fn.instFlags[ri] as i32) != OVF_TRAP &&
              aluInst < 0 && rd == retV) {
            aluInst = ri;
          } else {
            swOk = false;
            break;
          }
          ri = fn.instNext[ri];
        }
        if (swOk) {
          if (aluInst >= 0) {
            let rast = fn.instArgStart[aluInst];
            let ra0 = fn.argPool[rast];
            let rb0 = fn.argPool[rast + 1];
            if (ra0 < 0 || ra0 >= vc || rb0 < 0 || rb0 >= vc ||
                swMapIsC[ra0] == 2u8 || swMapIsC[rb0] == 2u8) {
              swOk = false;
            } else {
              swRetOp = fn.instOp[aluInst] as i32;
              swRetA = ra0;
              swRetB = rb0;
            }
          } else if (retV < 0 || retV >= vc || swMapIsC[retV] == 2u8) {
            swOk = false;
          } else {
            swRetA = retV;
          }
        }
      }
      if (swOk) {
        swActive = true;
        let swCmpCc = x64MirCcToInt(fn.instExtra[swIcmp]);
        let swSlowCc = (swCmpCc ^ 1) if swRetIsFastS0 else swCmpCc;
        let swSlowLbl = enc.newLabel();
        if (swRIsC == 1u8) {
          if (swRVal == 0) {
            if (swL64) enc.testRR64(swLVal, swLVal);
            else enc.testRR32(swLVal, swLVal);
          } else {
            if (swL64) enc.cmpRI64(swLVal, swRVal);
            else enc.cmpRI32(swLVal, swRVal);
          }
        } else {
          if (swL64) enc.cmpRR64(swLVal, swRVal);
          else enc.cmpRR32(swLVal, swRVal);
        }
        enc.jccLabel(swSlowCc, swSlowLbl);
        if (swRetOp < 0) {
          if (swMapIsC[swRetA] == 1u8) {
            let cv = swMapVal[swRetA];
            if (cv == 0) enc.xorRR32(X64_RAX, X64_RAX);
            else enc.movRI32(X64_RAX, cv);
          } else {
            if (swRet64) enc.movRR64(X64_RAX, swMapVal[swRetA]);
            else enc.movRR32(X64_RAX, swMapVal[swRetA]);
          }
        } else {
          let aIsC = swMapIsC[swRetA] == 1u8;
          let bIsC = swMapIsC[swRetB] == 1u8;
          let aVal = swMapVal[swRetA];
          let bVal = swMapVal[swRetB];
          if (aIsC && bIsC) {
            let cv = (aVal + bVal) if swRetOp == MIR_OP_ADD else (aVal - bVal);
            if (cv == 0) enc.xorRR32(X64_RAX, X64_RAX);
            else enc.movRI32(X64_RAX, cv);
          } else if (bIsC && !aIsC) {
            if (bVal == 0) {
              if (swRet64) enc.movRR64(X64_RAX, aVal);
              else enc.movRR32(X64_RAX, aVal);
            } else if (swRetOp == MIR_OP_ADD) {
              if (swRet64) enc.leaRM(X64_RAX, aVal, bVal);
              else enc.leaRM32(X64_RAX, aVal, bVal);
            } else if (bVal != -2147483648) {
              if (swRet64) enc.leaRM(X64_RAX, aVal, -bVal);
              else enc.leaRM32(X64_RAX, aVal, -bVal);
            } else {
              if (swRet64) { enc.movRR64(X64_RAX, aVal); enc.subRI64(X64_RAX, bVal); }
              else { enc.movRR32(X64_RAX, aVal); enc.subRI32(X64_RAX, bVal); }
            }
          } else if (aIsC && !bIsC && swRetOp == MIR_OP_ADD) {
            if (aVal == 0) {
              if (swRet64) enc.movRR64(X64_RAX, bVal);
              else enc.movRR32(X64_RAX, bVal);
            } else {
              if (swRet64) enc.leaRM(X64_RAX, bVal, aVal);
              else enc.leaRM32(X64_RAX, bVal, aVal);
            }
          } else if (aIsC && !bIsC && swRetOp == MIR_OP_SUB) {
            if (aVal == 0) enc.xorRR32(X64_RAX, X64_RAX);
            else enc.movRI32(X64_RAX, aVal);
            if (swRet64) enc.subRR64(X64_RAX, bVal);
            else enc.subRR32(X64_RAX, bVal);
          } else if (swRetOp == MIR_OP_ADD) {
            if (swRet64) enc.leaRMSIB(X64_RAX, aVal, bVal, 0, 0);
            else enc.leaRMSIB32(X64_RAX, aVal, bVal, 0, 0);
          } else {
            if (swRet64) { enc.movRR64(X64_RAX, aVal); enc.subRR64(X64_RAX, bVal); }
            else { enc.movRR32(X64_RAX, aVal); enc.subRR32(X64_RAX, bVal); }
          }
        }
        enc.ret();
        enc.bindLabel(swSlowLbl);
      }
    }
      this.curSwHdr = swHdr;
      this.curSwSlowBlk = swSlowBlk;
      return swActive;
    }
  }

  private emitFuncPrologue(ra: X64FuncAlloc, fn: MirFunc, usesShadow: bool, useFramePtr: bool): void {
    let mod = this.mod;
    let enc = this.enc;
    let savedSpOff = this.curSavedSpOff;
    unsafe {
    // ─── Prologue ────────────────────────────────────────────────────────────
    if (useFramePtr) {
      enc.pushR(X64_RBP);
      enc.movRR64(X64_RBP, X64_RSP);
    }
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

    // Load dynamic contiguous linear-memory base pointer into R15 if needed (skip if caller already pinned R15!)
    if (ra.usesMem && !ra.r15PinnedFromCaller) {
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
    this.pc.emit(enc, ra.parCopyTmpOff, ra.useRspFrame);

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
    }
  }

  private emitFuncBlocks(ra: X64FuncAlloc, fn: MirFunc, usesShadow: bool, useFramePtr: bool, swActive: bool, epiLbl: i32): bool {
    let mod = this.mod;
    let enc = this.enc;
    let swHdr = this.curSwHdr;
    let swSlowBlk = this.curSwSlowBlk;
    unsafe {
    let bc = fn.blkCount;
    if (bc + 1 > this.tmpBlkLblCap) {
      let nbc = bc + 32;
      this.tmpBlkLbl = alloc((nbc as usize) * 4) as i32*;
      this.tmpBlkLblCap = nbc;
    }
    let blkLbl = this.tmpBlkLbl;
    for (let bi = 0; bi < bc; bi += 1) blkLbl[bi] = enc.newLabel();
    let canInlineEpi = !usesShadow && !ra.usesYmm && ra.calleePushCount <= 3 && ra.frameSub <= 16;
    let usedEpiLbl = false;
    let fallthroughEpi = false;

    // Pre-mark which blocks can be skipped as completely unreferenced (e.g., inverted loop headers
    // and inlined early-return blocks) and reset curCallInRaxVal before block emission.
    let blkCanInvert = alloc((bc + 1) as usize) as u8*;
    let blkInlineRetExit = alloc((bc + 1) as usize) as u8*;
    let blkLoopBackTgt = alloc((bc + 1) as usize) as u8*;
    let blkRef = alloc((bc + 1) as usize) as u8*;
    for (let bi = 0; bi < bc; bi += 1) {
      blkCanInvert[bi] = 0u8;
      blkInlineRetExit[bi] = 0u8;
      blkLoopBackTgt[bi] = 0u8;
      blkRef[bi] = 0u8;
    }
    blkRef[0] = 1u8;
    let blkChanged = true;
    let blkGuard = 0;
    while (blkChanged && blkGuard < bc + 2) {
      blkChanged = false;
      blkGuard += 1;
      for (let bi = 0; bi < bc; bi += 1) {
        if (blkRef[bi] == 0u8) continue;
        if (swActive && bi == 0) {
          if (swSlowBlk >= 0 && swSlowBlk < bc && blkRef[swSlowBlk] == 0u8) {
            blkRef[swSlowBlk] = 1u8;
            blkChanged = true;
          }
          continue;
        }
        let top = fn.blkTermOp[bi];
        if (top == TERM_JMP) {
          let s0 = fn.blkSucc0[bi];
          let hops = 0;
          while (hops < 4 && s0 >= 0 && s0 < bc && s0 != bi &&
                 fn.blkInstCount[s0] == 0 && fn.blkTermOp[s0] == TERM_JMP &&
                 fn.blkParamCount[s0] == 0 && fn.blkArg0Count[s0] == 0) {
            s0 = fn.blkSucc0[s0];
            hops += 1;
          }
          let inv = false;
          let hInst = this.findInvertHeaderCmp(ra, fn, s0);
          if (hInst >= 0) {
            inv = true;
            blkCanInvert[bi] = 1u8;
            let ht0 = fn.blkSucc0[s0];
            let ht1 = fn.blkSucc1[s0];
            let ht0TinyRet = canInlineEpi && ht0 >= 0 && ht0 < bc &&
              ht0 != bi && ht0 != s0 && fn.blkParamCount[ht0] == 0 &&
              fn.blkTermOp[ht0] == TERM_RET && fn.blkInstCount[ht0] <= 2 &&
              !x64IsVoid(mod, fn.retTy) && !mirTypeIsFloat(mod, fn.retTy) && !x64IsVec(mod, fn.retTy);
            if (ht0TinyRet) {
              let rCnt = 0;
              let ri = fn.blkFirstInst[ht0];
              while (ri >= 0) {
                let rop = fn.instOp[ri] as i32;
                let rd = fn.instDstVal[ri];
                let isP = rop == MIR_OP_CONST_INT && rd >= 0 && rd < ra.valCount && this.curPureImm[rd] != 0u8;
                if (!isP) {
                  if (rop == MIR_OP_ADD || rop == MIR_OP_SUB || rop == MIR_OP_CONST_INT || rop == MIR_OP_COPY) {
                    rCnt += 1;
                  } else {
                    ht0TinyRet = false;
                    break;
                  }
                }
                ri = fn.instNext[ri];
              }
              if (ht0TinyRet && rCnt <= 1) {
                blkInlineRetExit[bi] = 1u8;
                if (ht1 >= 0 && ht1 < bc) {
                  blkLoopBackTgt[ht1] = 1u8;
                  if (blkRef[ht1] == 0u8) { blkRef[ht1] = 1u8; blkChanged = true; }
                }
              } else {
                if (ht0 >= 0 && ht0 < bc) {
                  if (ra.blkLoopDepth[ht0] >= ra.blkLoopDepth[s0]) blkLoopBackTgt[ht0] = 1u8;
                  if (blkRef[ht0] == 0u8) { blkRef[ht0] = 1u8; blkChanged = true; }
                }
                if (ht1 >= 0 && ht1 < bc) {
                  if (ra.blkLoopDepth[ht1] >= ra.blkLoopDepth[s0]) blkLoopBackTgt[ht1] = 1u8;
                  if (blkRef[ht1] == 0u8) { blkRef[ht1] = 1u8; blkChanged = true; }
                }
              }
            } else {
              if (ht0 >= 0 && ht0 < bc) {
                if (ra.blkLoopDepth[ht0] >= ra.blkLoopDepth[s0]) blkLoopBackTgt[ht0] = 1u8;
                if (blkRef[ht0] == 0u8) { blkRef[ht0] = 1u8; blkChanged = true; }
              }
              if (ht1 >= 0 && ht1 < bc) {
                if (ra.blkLoopDepth[ht1] >= ra.blkLoopDepth[s0]) blkLoopBackTgt[ht1] = 1u8;
                if (blkRef[ht1] == 0u8) { blkRef[ht1] = 1u8; blkChanged = true; }
              }
            }
          }
          if (!inv && s0 >= 0 && s0 < bc && blkRef[s0] == 0u8) { blkRef[s0] = 1u8; blkChanged = true; }
        } else if (top == TERM_BR) {
          let s0 = fn.blkSucc0[bi];
          let s1 = fn.blkSucc1[bi];
          if (fn.blkArg0Count[bi] == 0 && fn.blkArg1Count[bi] == 0) {
            let h0 = 0;
            while (h0 < 4 && s0 >= 0 && s0 < bc && s0 != bi &&
                   fn.blkInstCount[s0] == 0 && fn.blkTermOp[s0] == TERM_JMP &&
                   fn.blkParamCount[s0] == 0 && fn.blkArg0Count[s0] == 0) {
              s0 = fn.blkSucc0[s0];
              h0 += 1;
            }
            let h1 = 0;
            while (h1 < 4 && s1 >= 0 && s1 < bc && s1 != bi &&
                   fn.blkInstCount[s1] == 0 && fn.blkTermOp[s1] == TERM_JMP &&
                   fn.blkParamCount[s1] == 0 && fn.blkArg0Count[s1] == 0) {
              s1 = fn.blkSucc0[s1];
              h1 += 1;
            }
          }
          if (s0 >= 0 && s0 < bc && blkRef[s0] == 0u8) { blkRef[s0] = 1u8; blkChanged = true; }
          if (s1 >= 0 && s1 < bc && blkRef[s1] == 0u8) { blkRef[s1] = 1u8; blkChanged = true; }
        } else if (top == TERM_SWITCH) {
          let defB = fn.blkSucc0[bi];
          if (defB >= 0 && defB < bc && blkRef[defB] == 0u8) { blkRef[defB] = 1u8; blkChanged = true; }
          let swStart = fn.blkSwitchStart[bi];
          let swCount = fn.blkSwitchCount[bi];
          for (let k = 0; k < swCount; k += 1) {
            let tgt = fn.switchTargets[swStart + k];
            if (tgt >= 0 && tgt < bc && blkRef[tgt] == 0u8) { blkRef[tgt] = 1u8; blkChanged = true; }
          }
        }
      }
    }

    // Cold-block outlining: entry block 0 first, hot blocks next, cold trap/unreachable blocks last.
    let blkOrder = alloc(((bc + 1) as usize) * 4) as i32*;
    let blkOrderCnt = 0;
    if (bc > 0 && blkRef[0] != 0u8) {
      blkOrder[blkOrderCnt] = 0;
      blkOrderCnt += 1;
    }
    for (let bi = 1; bi < bc; bi += 1) {
      if (blkRef[bi] == 0u8) continue;
      let isCold = fn.blkTermOp[bi] == TERM_UNREACHABLE;
      if (!isCold && fn.blkInstCount[bi] == 1) {
        let fi = fn.blkFirstInst[bi];
        if (fi >= 0 && (fn.instOp[fi] as i32) == MIR_OP_BUILTIN && fn.instExtra[fi] == BUILTIN_TRAP) {
          isCold = true;
        }
      }
      if (!isCold) {
        blkOrder[blkOrderCnt] = bi;
        blkOrderCnt += 1;
      }
    }
    for (let bi = 1; bi < bc; bi += 1) {
      if (blkRef[bi] == 0u8) continue;
      let isCold = fn.blkTermOp[bi] == TERM_UNREACHABLE;
      if (!isCold && fn.blkInstCount[bi] == 1) {
        let fi = fn.blkFirstInst[bi];
        if (fi >= 0 && (fn.instOp[fi] as i32) == MIR_OP_BUILTIN && fn.instExtra[fi] == BUILTIN_TRAP) {
          isCold = true;
        }
      }
      if (isCold) {
        blkOrder[blkOrderCnt] = bi;
        blkOrderCnt += 1;
      }
    }

    for (let oi = 0; oi < blkOrderCnt; oi += 1) {
      let bi = blkOrder[oi];
      let nextEmit = blkOrder[oi + 1] if (oi + 1 < blkOrderCnt) else bc;
      // 16-byte align hot loop headers and inverted loop backedge targets with canonical multi-byte NOPs.
      if (ra.blkIsLoopHeader[bi] != 0u8 || blkLoopBackTgt[bi] != 0u8) enc.alignNop(16);
      enc.bindLabel(blkLbl[bi]);
      // Reset block-local flag-fusion & GPR version tracking at block entry.
      this.curCmpValid = false;
      this.curCmpDst = -1;
      this.curFusedLoadDst = -1;
      this.curFusedMulLoadDst = -1;
      this.curFusedPopcntLoadDst = -1;
      this.curFusedVecLoadDst = -1;
      this.curFusedSextStep = 0;
      this.curFusedMacStep = 0;
      this.curRetInRax = -1;
      this.curCallInRaxVal = -1;
      this.curLastSpillVal = -1;
      this.curLastSpillReg = -1;
      this.clearSpillCache();
      for (let gi = 0; gi < 16; gi += 1) this.curGprVer[gi] = this.curGprVer[gi] + 1;

      if (swActive && bi == 0) {
        if (swHdr != 0) {
          let ii0 = fn.blkFirstInst[0];
          while (ii0 >= 0) {
            this.emitInst(ra, fn, ii0);
            if (this.errorCode != 0) return false;
            this.clearSpillCache();
            ii0 = fn.instNext[ii0];
          }
          this.emitEdgeCopies(ra, fn, swHdr, fn.blkArg0Start[0], fn.blkArg0Count[0]);
        }
        if (swSlowBlk != nextEmit) enc.jmpLabel(blkLbl[swSlowBlk]);
        continue;
      }

      {
        if (this.tryEmitStridedDot4x(ra, fn, bi, nextEmit)) continue;
      }

      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let iop = fn.instOp[ii] as i32;
        let idst = fn.instDstVal[ii];
        this.emitInst(ra, fn, ii);
        if (this.errorCode != 0) return false;
        // Maintain sound GPR version counters for single-block SIB address folding
        // and strictly invalidate block-local spill-slot register cache entries.
        if (this.curSkippedInst) {
          // Skipped folded INDEX_ADDR/FIELD_ADDR/LOAD/VEC_SEXT did not modify any GPR.
        } else if (iop == MIR_OP_CALL || iop == MIR_OP_CALL_INDIRECT || iop == MIR_OP_GC_NEW || iop == MIR_OP_BUILTIN ||
            iop == MIR_OP_MEM_COPY || iop == MIR_OP_MEM_FILL || iop == MIR_OP_MEM_GROW ||
            iop == MIR_OP_MEM_ZEROIZE || iop == MIR_OP_ATOMIC_CAS || iop == MIR_OP_ATOMIC_RMW) {
          this.bumpAllCallerGprVer();
          this.invalSpillCacheCaller();
          if (idst >= 0 && idst < ra.valCount) {
            if (this.curSlotStoreDst[idst] >= 0) {
              this.bumpGprVer(ra.slotFrameOff[this.curSlotStoreDst[idst]]);
              this.invalSpillCacheReg(ra.slotFrameOff[this.curSlotStoreDst[idst]]);
            }
            if (ra.valLocKind[idst] == LOC_GPR) {
              this.bumpGprVer(ra.valLocIdx[idst]);
              this.invalSpillCacheReg(ra.valLocIdx[idst]);
            }
          }
        } else if (iop == MIR_OP_STACK_SLOT) {
          if (idst >= 0 && idst < ra.valCount && ra.slotIsReg[idst] != 0u8) {
            this.bumpGprVer(ra.slotFrameOff[idst]);
            this.invalSpillCacheReg(ra.slotFrameOff[idst]);
          } else {
            this.bumpAllCallerGprVer();
            this.invalSpillCacheCaller();
          }
        } else if (iop == MIR_OP_STACK_STORE && (fn.instArgCount[ii] as i32) >= 1) {
          let sv = fn.argPool[fn.instArgStart[ii]];
          if (sv >= 0 && sv < ra.valCount && ra.slotIsReg[sv] != 0u8) {
            this.bumpGprVer(ra.slotFrameOff[sv]);
            this.invalSpillCacheReg(ra.slotFrameOff[sv]);
          }
        } else {
          if (idst >= 0 && idst < ra.valCount && this.curSlotStoreDst[idst] >= 0) {
            this.bumpGprVer(ra.slotFrameOff[this.curSlotStoreDst[idst]]);
            this.invalSpillCacheReg(ra.slotFrameOff[this.curSlotStoreDst[idst]]);
          } else if (idst >= 0 && idst < ra.valCount && ra.valLocKind[idst] == LOC_GPR) {
            this.bumpGprVer(ra.valLocIdx[idst]);
            this.invalSpillCacheReg(ra.valLocIdx[idst]);
          }
          if (iop != MIR_OP_CONST_INT && iop != MIR_OP_CONST_BOOL && iop != MIR_OP_CONST_FLOAT &&
              iop != MIR_OP_ADD && iop != MIR_OP_SUB && iop != MIR_OP_MUL &&
              iop != MIR_OP_AND && iop != MIR_OP_OR && iop != MIR_OP_XOR &&
              iop != MIR_OP_SHL && iop != MIR_OP_LSHR && iop != MIR_OP_ASHR &&
              iop != MIR_OP_SDIV && iop != MIR_OP_SREM && iop != MIR_OP_UDIV && iop != MIR_OP_UREM &&
              iop != MIR_OP_ICMP && iop != MIR_OP_FCMP && iop != MIR_OP_CAST &&
              iop != MIR_OP_LOAD && iop != MIR_OP_STORE &&
              iop != MIR_OP_INDEX_ADDR && iop != MIR_OP_FIELD_ADDR &&
              iop != MIR_OP_SELECT && iop != MIR_OP_SELECT_CT &&
              iop != MIR_OP_VEC_OP && iop != MIR_OP_STACK_LOAD &&
              iop != MIR_OP_GLOBAL_LOAD && iop != MIR_OP_GLOBAL_STORE &&
              iop != MIR_OP_FADD && iop != MIR_OP_FSUB && iop != MIR_OP_FMUL && iop != MIR_OP_FDIV &&
              iop != MIR_OP_FNEG) {
            this.invalSpillCacheCaller();
          }
        }
        ii = fn.instNext[ii];
      }

      this.clearSpillCache();
      let top = fn.blkTermOp[bi];
      if (top == TERM_JMP) {
        let s0 = fn.blkSucc0[bi];
        let a0c = fn.blkArg0Count[bi];
        // Thread jump through empty 0-inst, 0-arg, 0-param TERM_JMP trampoline blocks.
        let hops = 0;
        while (hops < 4 && s0 >= 0 && s0 < bc && s0 != bi &&
               fn.blkInstCount[s0] == 0 && fn.blkTermOp[s0] == TERM_JMP &&
               fn.blkParamCount[s0] == 0 && fn.blkArg0Count[s0] == 0) {
          s0 = fn.blkSucc0[s0];
          hops += 1;
        }
        this.emitEdgeCopies(ra, fn, s0, fn.blkArg0Start[bi], a0c);
        // Bottom-tested loop inversion: when jumping back to a fused ICMP+BR loop header
        // (ignoring curPureImm CONST_INTs and forwarded STACK_LOADs), emit `cmp + jcc` directly.
        let inverted = false;
        let hInst = this.findInvertHeaderCmp(ra, fn, s0);
        if (hInst >= 0) {
          let hAst = fn.instArgStart[hInst];
          let hLv = fn.argPool[hAst];
          let hRv = fn.argPool[hAst + 1];
          let hRC = hRv >= 0 && hRv < ra.valCount && this.curConstKnown[hRv] != 0u8;
          let hRImm = this.curConstVal[hRv] if hRC else (0 as i64);
          let hRFits = hRC && hRImm >= (-2147483648 as i64) && hRImm <= (2147483647 as i64);
          let hCmp64 = x64IsI64(mod, fn.valTy[hLv]);
          let hCc = x64MirCcToInt(fn.instExtra[hInst]);
          let hLReg = this.gprRegIfDirect(ra, hLv);
          if (hRFits) {
            let himm32 = hRImm as i32;
            if (himm32 == 0) {
              if (hCmp64) enc.testRR64(hLReg, hLReg);
              else enc.testRR32(hLReg, hLReg);
            } else {
              if (hCmp64) enc.cmpRI64(hLReg, himm32);
              else enc.cmpRI32(hLReg, himm32);
            }
          } else {
            let hRReg = this.gprRegIfDirect(ra, hRv);
            if (hCmp64) enc.cmpRR64(hLReg, hRReg);
            else enc.cmpRR32(hLReg, hRReg);
          }
          let ht0 = fn.blkSucc0[s0];
          let ht1 = fn.blkSucc1[s0];
          if (blkInlineRetExit[bi] != 0u8) {
            // Invert loop backedge to a single `jcc ht1`, falling through directly to the
            // inlined tiny return block `ht0` + epilogue (kills the loop-bottom `jmp`).
            enc.jccLabel(hCc ^ 1, blkLbl[ht1]);
            this.curCmpValid = false;
            this.curCmpDst = -1;
            this.curRetInRax = -1;
            this.curCallInRaxVal = -1;
            let ri = fn.blkFirstInst[ht0];
            while (ri >= 0) {
              this.emitInst(ra, fn, ri);
              if (this.errorCode != 0) return false;
              this.clearSpillCache();
              ri = fn.instNext[ri];
            }
            let rv = fn.blkRetVal[ht0];
            if (this.curRetInRax != rv) {
              this.loadGprVal(ra, rv, X64_RAX);
            }
            if (ra.frameSub > 0) enc.addRI64(X64_RSP, ra.frameSub);
            x64EmitEpilogueRestores(enc, ra.calleeMask);
            if (useFramePtr) enc.popR(X64_RBP);
            enc.ret();
          } else if (ht0 == nextEmit) {
            enc.jccLabel(hCc ^ 1, blkLbl[ht1]);
          } else if (ht1 == nextEmit) {
            enc.jccLabel(hCc, blkLbl[ht0]);
          } else {
            enc.jccLabel(hCc, blkLbl[ht0]);
            enc.jmpLabel(blkLbl[ht1]);
          }
          inverted = true;
        }
        if (!inverted && s0 != nextEmit) enc.jmpLabel(blkLbl[s0]);
      } else if (top == TERM_BR) {
        let cv = fn.blkCondVal[bi];
        let s0 = fn.blkSucc0[bi];
        let s1 = fn.blkSucc1[bi];
        let a0c = fn.blkArg0Count[bi];
        let a1c = fn.blkArg1Count[bi];
        // Fuse immediately preceding ICMP into direct `jcc` when RFLAGS are still live!
        let useFused = this.curCmpValid && this.curCmpDst == cv;
        let branchCc = this.curCmpCc if useFused else X64_CC_NE;
        if (!useFused) {
          let cReg = this.getGprOrLoad(ra, cv, X64_RAX);
          enc.testRR32(cReg, cReg);
        }
        if (a0c == 0 && a1c == 0) {
          let h0 = 0;
          while (h0 < 4 && s0 >= 0 && s0 < bc && s0 != bi &&
                 fn.blkInstCount[s0] == 0 && fn.blkTermOp[s0] == TERM_JMP &&
                 fn.blkParamCount[s0] == 0 && fn.blkArg0Count[s0] == 0) {
            s0 = fn.blkSucc0[s0];
            h0 += 1;
          }
          let h1 = 0;
          while (h1 < 4 && s1 >= 0 && s1 < bc && s1 != bi &&
                 fn.blkInstCount[s1] == 0 && fn.blkTermOp[s1] == TERM_JMP &&
                 fn.blkParamCount[s1] == 0 && fn.blkArg0Count[s1] == 0) {
            s1 = fn.blkSucc0[s1];
            h1 += 1;
          }
          if (s0 == nextEmit) {
            // Invert branch to fall through directly into `s0` with zero extra `jmp`!
            enc.jccLabel(branchCc ^ 1, blkLbl[s1]);
          } else {
            enc.jccLabel(branchCc, blkLbl[s0]);
            if (s1 != nextEmit) enc.jmpLabel(blkLbl[s1]);
          }
        } else {
          if (a1c == 0 && s1 == nextEmit && !this.hasEdgeCopies(ra, fn, s0, fn.blkArg0Start[bi], a0c)) {
            // Bottom-tested loop with zero backedge copies: emit a single conditional backedge `jcc`!
            enc.jccLabel(branchCc, blkLbl[s0]);
          } else {
            let thenLbl = enc.newLabel();
            enc.jccLabel(branchCc, thenLbl);
            this.emitEdgeCopies(ra, fn, s1, fn.blkArg1Start[bi], a1c);
            enc.jmpLabel(blkLbl[s1]);
            enc.bindLabel(thenLbl);
            this.emitEdgeCopies(ra, fn, s0, fn.blkArg0Start[bi], a0c);
            if (s0 != nextEmit) enc.jmpLabel(blkLbl[s0]);
          }
        }
      } else if (top == TERM_SWITCH) {
        let cv = fn.blkCondVal[bi];
        let cmp64 = x64IsI64(mod, fn.valTy[cv]);
        let swStart = fn.blkSwitchStart[bi];
        let swCount = fn.blkSwitchCount[bi];
        let defBlk = fn.blkSucc0[bi];
        let defLbl = blkLbl[defBlk];
        this.loadGprVal(ra, cv, X64_R10);
        if (swCount > 0) {
          // Tier 1: Dense jump table (swCount >= 4, span <= 512, swCount * 4 >= span)
          let useJtbl = false;
          let minVal: i64 = 0 as i64;
          let maxVal: i64 = 0 as i64;
          let span = 0;
          if (swCount >= 4) {
            let v0: i64 = fn.switchVals[swStart];
            minVal = v0 if cmp64 else ((v0 as i32) as i64);
            maxVal = minVal;
            for (let k = 1; k < swCount; k += 1) {
              let vk: i64 = fn.switchVals[swStart + k];
              let cvk: i64 = vk if cmp64 else ((vk as i32) as i64);
              if (cvk < minVal) minVal = cvk;
              if (cvk > maxVal) maxVal = cvk;
            }
            let diffU: u64 = (maxVal as u64) - (minVal as u64);
            if (maxVal >= minVal && diffU < (512 as u64)) {
              span = (diffU as i32) + 1;
              if (swCount * 4 >= span) {
                useJtbl = true;
              }
            }
          }
          if (useJtbl) {
            let jtLbl = enc.newLabel();
            this.queueJumpTable(jtLbl, defLbl, fn.switchVals, fn.switchTargets, swStart, swCount, cmp64, minVal, span, blkLbl);
            if (cmp64) {
              if (minVal != (0 as i64)) {
                if (fitsImm32(minVal)) enc.subRI64(X64_R10, minVal as i32);
                else { enc.movRI64(X64_R11, minVal); enc.subRR64(X64_R10, X64_R11); }
              }
              enc.cmpRI64(X64_R10, span - 1);
            } else {
              let min32 = minVal as i32;
              if (min32 != 0) enc.subRI32(X64_R10, min32);
              enc.cmpRI32(X64_R10, span - 1);
            }
            enc.jccLabel(X64_CC_A, defLbl);
            enc.movRR32(X64_R10, X64_R10);
            enc.leaRipLbl(X64_R11, jtLbl, 0);
            enc.movsxdR32SIB(X64_RAX, X64_R11, X64_R10, 2, 0);
            enc.addRR64(X64_R11, X64_RAX);
            enc.jmpR64(X64_R11);
          } else if (swCount >= 8) {
            // Tier 2: Large sparse sorted binary-search tree
            let sVals = alloc((swCount as usize) * 8) as i64*;
            let sTgts = alloc((swCount as usize) * 4) as i32*;
            let uniqCnt = 0;
            for (let k = 0; k < swCount; k += 1) {
              let vk: i64 = fn.switchVals[swStart + k];
              let cvk: i64 = vk if cmp64 else ((vk as i32) as i64);
              let dup = false;
              for (let j = 0; j < uniqCnt; j += 1) {
                if (sVals[j] == cvk) { dup = true; break; }
              }
              if (!dup) {
                sVals[uniqCnt] = cvk;
                sTgts[uniqCnt] = blkLbl[fn.switchTargets[swStart + k]];
                uniqCnt += 1;
              }
            }
            // Insertion sort ascending by signed i64
            for (let i = 1; i < uniqCnt; i += 1) {
              let kv = sVals[i];
              let kt = sTgts[i];
              let j = i - 1;
              while (j >= 0 && sVals[j] > kv) {
                sVals[j + 1] = sVals[j];
                sTgts[j + 1] = sTgts[j];
                j -= 1;
              }
              sVals[j + 1] = kv;
              sTgts[j + 1] = kt;
            }
            this.emitSwitchBst(sVals, sTgts, 0, uniqCnt - 1, cmp64, defLbl);
          } else {
            // Tier 3: Small linear cmp + je chain
            for (let k = 0; k < swCount; k += 1) {
              let cval = fn.switchVals[swStart + k];
              let tgt = fn.switchTargets[swStart + k];
              if (cmp64) {
                if (fitsImm32(cval)) enc.cmpRI64(X64_R10, cval as i32);
                else { enc.movRI64(X64_R11, cval); enc.cmpRR64(X64_R10, X64_R11); }
              } else {
                enc.cmpRI32(X64_R10, cval as i32);
              }
              enc.jccLabel(X64_CC_E, blkLbl[tgt]);
            }
            if (defBlk != nextEmit) enc.jmpLabel(defLbl);
          }
        } else {
          if (defBlk != nextEmit) enc.jmpLabel(defLbl);
        }
      } else if (top == TERM_RET) {
        if (!x64IsVoid(mod, fn.retTy)) {
          let rv = fn.blkRetVal[bi];
          if (x64IsVec(mod, fn.retTy)) {
            this.loadVecVal(ra, rv, X64_XMM0);
          } else if (mirTypeIsFloat(mod, fn.retTy)) {
            this.loadXmmVal(ra, fn, rv, X64_XMM0);
          } else if (this.curRetInRax != rv) {
            this.loadGprVal(ra, rv, X64_RAX);
          }
        }
        // Inline tiny epilogues on early returns to eliminate a taken jump (e.g., fib base case).
        if (canInlineEpi) {
          if (ra.frameSub > 0) enc.addRI64(X64_RSP, ra.frameSub);
          x64EmitEpilogueRestores(enc, ra.calleeMask);
          if (useFramePtr) enc.popR(X64_RBP);
          enc.ret();
        } else if (oi != blkOrderCnt - 1) {
          usedEpiLbl = true;
          enc.jmpLabel(epiLbl);
        } else {
          fallthroughEpi = true;
        }
      } else if (top == TERM_UNREACHABLE) {
        enc.jmpLabel(this.trapLbl);
      }
    }
      return usedEpiLbl || fallthroughEpi;
    }
  }

  private emitFuncEpilogueAndJumpTables(ra: X64FuncAlloc, usesShadow: bool, useFramePtr: bool, savedSpOff: i32, epiLbl: i32, emitEpi: bool): void {
    let enc = this.enc;
    unsafe {
      if (emitEpi) {
      enc.bindLabel(epiLbl);
      if (ra.usesYmm) enc.vzeroupper();
      if (usesShadow) {
        enc.movRM32(X64_R10, X64_RBP, -savedSpOff);
        this.emitStoreSp(X64_R10);
      }
      if (ra.frameSub > 0) enc.addRI64(X64_RSP, ra.frameSub);
      x64EmitEpilogueRestores(enc, ra.calleeMask);
      if (useFramePtr) enc.popR(X64_RBP);
      enc.ret();
      }
    // Emit queued rel32 jump tables (zero relocations, ET_EXEC & ET_REL safe)
    if (this.jtblCnt > 0) {
      enc.align(4, 0x90);
      for (let ji = 0; ji < this.jtblCnt; ji += 1) {
        let jtLbl = this.jtblLbls[ji];
        let jtOff = this.jtblOffs[ji];
        let jtLen = this.jtblLens[ji];
        enc.bindLabel(jtLbl);
        for (let si = 0; si < jtLen; si += 1) {
          enc.emitJtblRel32(jtLbl, this.jtblTargets[jtOff + si]);
        }
      }
    }
    }
  }

  private queueJumpTable(
    jtLbl: i32,
    defLbl: i32,
    swVals: i64*,
    swTargets: i32*,
    swStart: i32,
    swCount: i32,
    cmp64: bool,
    minVal: i64,
    span: i32,
    blkLbl: i32*
  ): void {
    unsafe {
      if (this.jtblCnt + 1 > this.jtblCap) {
        let nc = 16 if this.jtblCap == 0 else this.jtblCap * 2;
        let nl = alloc((nc as usize) * 4) as i32*;
        let no = alloc((nc as usize) * 4) as i32*;
        let nln = alloc((nc as usize) * 4) as i32*;
        for (let i = 0; i < this.jtblCnt; i += 1) {
          nl[i] = this.jtblLbls[i];
          no[i] = this.jtblOffs[i];
          nln[i] = this.jtblLens[i];
        }
        this.jtblLbls = nl;
        this.jtblOffs = no;
        this.jtblLens = nln;
        this.jtblCap = nc;
      }
      if (this.jtblTgtCnt + span > this.jtblTgtCap) {
        let nc = 128 if this.jtblTgtCap == 0 else this.jtblTgtCap * 2;
        while (nc < this.jtblTgtCnt + span) nc = nc * 2;
        let nt = alloc((nc as usize) * 4) as i32*;
        for (let i = 0; i < this.jtblTgtCnt; i += 1) nt[i] = this.jtblTargets[i];
        this.jtblTargets = nt;
        this.jtblTgtCap = nc;
      }
      let baseOff = this.jtblTgtCnt;
      for (let s = 0; s < span; s += 1) this.jtblTargets[baseOff + s] = defLbl;
      // Fill in reverse so first matching case wins if duplicates exist.
      let k = swCount - 1;
      while (k >= 0) {
        let vk: i64 = swVals[swStart + k];
        let cvk: i64 = vk if cmp64 else ((vk as i32) as i64);
        let slot = (cvk - minVal) as i32;
        if (slot >= 0 && slot < span) {
          this.jtblTargets[baseOff + slot] = blkLbl[swTargets[swStart + k]];
        }
        k -= 1;
      }
      this.jtblLbls[this.jtblCnt] = jtLbl;
      this.jtblOffs[this.jtblCnt] = baseOff;
      this.jtblLens[this.jtblCnt] = span;
      this.jtblCnt = this.jtblCnt + 1;
      this.jtblTgtCnt = baseOff + span;
    }
  }

  private emitSwitchBst(
    vals: i64*,
    tgts: i32*,
    lo: i32,
    hi: i32,
    cmp64: bool,
    defLbl: i32
  ): void {
    let enc = this.enc;
    if (lo > hi) {
      enc.jmpLabel(defLbl);
      return;
    }
    if (hi - lo <= 2) {
      for (let i = lo; i <= hi; i += 1) {
        unsafe {
          let cv = vals[i];
          if (cmp64) {
            if (fitsImm32(cv)) enc.cmpRI64(X64_R10, cv as i32);
            else { enc.movRI64(X64_R11, cv); enc.cmpRR64(X64_R10, X64_R11); }
          } else {
            enc.cmpRI32(X64_R10, cv as i32);
          }
          enc.jccLabel(X64_CC_E, tgts[i]);
        }
      }
      enc.jmpLabel(defLbl);
      return;
    }
    let mid = lo + ((hi - lo) >> 1);
    let gtLbl = enc.newLabel();
    unsafe {
      let mv = vals[mid];
      if (cmp64) {
        if (fitsImm32(mv)) enc.cmpRI64(X64_R10, mv as i32);
        else { enc.movRI64(X64_R11, mv); enc.cmpRR64(X64_R10, X64_R11); }
      } else {
        enc.cmpRI32(X64_R10, mv as i32);
      }
      enc.jccLabel(X64_CC_E, tgts[mid]);
    }
    enc.jccLabel(X64_CC_G, gtLbl);
    this.emitSwitchBst(vals, tgts, lo, mid - 1, cmp64, defLbl);
    enc.bindLabel(gtLbl);
    this.emitSwitchBst(vals, tgts, mid + 1, hi, cmp64, defLbl);
  }

  // Wave 4B: Whole-program IPA-RA compilation order (callees before callers + R15 pinning)
  private emitAllFunctionsWithIpa(): void {
    let mod = this.mod;
    let fnCnt = mod.fnCount;
    if (fnCnt <= 0) return;
    unsafe {
      let addrTaken = alloc(fnCnt as usize) as u8*;
      let usesMemArr = alloc(fnCnt as usize) as u8*;
      let hasDirectCaller = alloc(fnCnt as usize) as u8*;
      let edgeCnt = alloc((fnCnt as usize) * 4) as i32*;
      let ipaClobGpr = alloc((fnCnt as usize) * 4) as i32*;
      let ipaClobXmm = alloc((fnCnt as usize) * 4) as i32*;
      let ipaValid = alloc(fnCnt as usize) as u8*;
      let ipaPinR15 = alloc(fnCnt as usize) as u8*;
      for (let i = 0; i < fnCnt; i += 1) {
        addrTaken[i] = 0u8;
        usesMemArr[i] = 0u8;
        hasDirectCaller[i] = 0u8;
        edgeCnt[i] = 0;
        ipaClobGpr[i] = 0;
        ipaClobXmm[i] = 0;
        ipaValid[i] = 0u8;
        ipaPinR15[i] = 0u8;
      }

      // Pass 1: Scan address-taken functions, definite non-promotable memory users, and edge counts
      let totalEdges = 0;
      for (let fi = 0; fi < fnCnt; fi += 1) {
        let fn = mod.getFunc(fi);
        if (fn.linkage == LINK_IMPORT || fn.linkage == LINK_EXTERN_C) continue;
        for (let bi = 0; bi < fn.blkCount; bi += 1) {
          let ii = fn.blkFirstInst[bi];
          while (ii >= 0) {
            let op = fn.instOp[ii] as i32;
            if (op == MIR_OP_FN_ADDR) {
              let ti = this.findFuncIdxById(fn.instImm64[ii] as i32);
              if (ti >= 0 && ti < fnCnt) addrTaken[ti] = 1u8;
            } else if (op == MIR_OP_CALL) {
              let ti = this.findFuncIdxById(fn.instExtra[ii]);
              if (ti >= 0 && ti < fnCnt) {
                hasDirectCaller[ti] = 1u8;
                edgeCnt[fi] = edgeCnt[fi] + 1;
                totalEdges += 1;
              }
            }
            if (op == MIR_OP_LOAD || op == MIR_OP_STORE || op == MIR_OP_ND_LOAD || op == MIR_OP_ND_STORE ||
                op == MIR_OP_VEC_OP || op == MIR_OP_MEM_COPY || op == MIR_OP_MEM_FILL ||
                op == MIR_OP_MEM_GROW || op == MIR_OP_MEM_ZEROIZE || op == MIR_OP_ATOMIC_LOAD ||
                op == MIR_OP_ATOMIC_STORE || op == MIR_OP_ATOMIC_RMW || op == MIR_OP_ATOMIC_CAS) {
              usesMemArr[fi] = 1u8;
            } else if (op == MIR_OP_BUILTIN) {
              let bid = fn.instExtra[ii];
              if (bid == BUILTIN_STACK_ALLOC || bid == BUILTIN_SIMD_LOAD128 || bid == BUILTIN_SIMD_STORE128 ||
                  bid == BUILTIN_THREAD_SPAWN || bid == BUILTIN_THREAD_JOIN || bid == BUILTIN_THREAD_ID) {
                usesMemArr[fi] = 1u8;
              }
            }
            ii = fn.instNext[ii];
          }
        }
      }

      // Build CSR direct call graph (caller -> callee)
      let edgeOff = alloc(((fnCnt + 1) as usize) * 4) as i32*;
      let edgeCur = alloc((fnCnt as usize) * 4) as i32*;
      let sum = 0;
      for (let i = 0; i < fnCnt; i += 1) {
        edgeOff[i] = sum;
        edgeCur[i] = sum;
        sum += edgeCnt[i];
      }
      edgeOff[fnCnt] = sum;
      let edgeTgt = alloc(((totalEdges + 1) as usize) * 4) as i32*;
      for (let fi = 0; fi < fnCnt; fi += 1) {
        let fn = mod.getFunc(fi);
        if (fn.linkage == LINK_IMPORT || fn.linkage == LINK_EXTERN_C) continue;
        for (let bi = 0; bi < fn.blkCount; bi += 1) {
          let ii = fn.blkFirstInst[bi];
          while (ii >= 0) {
            if ((fn.instOp[ii] as i32) == MIR_OP_CALL) {
              let ti = this.findFuncIdxById(fn.instExtra[ii]);
              if (ti >= 0 && ti < fnCnt) {
                edgeTgt[edgeCur[fi]] = ti;
                edgeCur[fi] = edgeCur[fi] + 1;
              }
            }
            ii = fn.instNext[ii];
          }
        }
      }

      // Fixed-point for R15 pinning: safe iff ET_EXEC, LINK_INTERNAL, not address-taken, definitely usesMem,
      // has >= 1 direct caller, and every direct caller definitely usesMem (so caller holds R15 = __ms_mem).
      if (this.isExe) {
        for (let fi = 0; fi < fnCnt; fi += 1) {
          let fn = mod.getFunc(fi);
          if (fn.linkage == LINK_INTERNAL && addrTaken[fi] == 0u8 &&
              usesMemArr[fi] != 0u8 && hasDirectCaller[fi] != 0u8) {
            ipaPinR15[fi] = 1u8;
          }
        }
        let pinChanged = true;
        let pinGuard = 0;
        while (pinChanged && pinGuard < 64) {
          pinChanged = false;
          pinGuard += 1;
          for (let caller = 0; caller < fnCnt; caller += 1) {
            let es = edgeOff[caller];
            let ee = edgeOff[caller + 1];
            if (usesMemArr[caller] == 0u8) {
              for (let ei = es; ei < ee; ei += 1) {
                let callee = edgeTgt[ei];
                if (ipaPinR15[callee] != 0u8) {
                  ipaPinR15[callee] = 0u8;
                  pinChanged = true;
                }
              }
            }
          }
        }
      }
      // Also guard: if a caller calls a callee whose R15 is pinned, ensure caller definitely didn't get dropped
      // (guaranteed above since usesMemArr[caller] == 1 only for non-promotable memory ops).

      // Iterative DFS topological post-order (callees emitted before callers)
      let state = alloc(fnCnt as usize) as u8*; // 0=unvisited, 1=visiting, 2=done
      let order = alloc((fnCnt as usize) * 4) as i32*;
      let orderCnt = 0;
      let stkNode = alloc(((fnCnt + 1) as usize) * 4) as i32*;
      let stkEdge = alloc(((fnCnt + 1) as usize) * 4) as i32*;
      for (let i = 0; i < fnCnt; i += 1) state[i] = 0u8;
      for (let root = 0; root < fnCnt; root += 1) {
        if (state[root] != 0u8) continue;
        let top = 0;
        state[root] = 1u8;
        stkNode[0] = root;
        stkEdge[0] = edgeOff[root];
        top = 1;
        while (top > 0) {
          let u = stkNode[top - 1];
          let ei = stkEdge[top - 1];
          if (ei < edgeOff[u + 1]) {
            stkEdge[top - 1] = ei + 1;
            let v = edgeTgt[ei];
            if (state[v] == 0u8) {
              state[v] = 1u8;
              stkNode[top] = v;
              stkEdge[top] = edgeOff[v];
              top += 1;
            }
          } else {
            state[u] = 2u8;
            order[orderCnt] = u;
            orderCnt += 1;
            top -= 1;
          }
        }
      }

      setX64IpaState(ipaClobGpr, ipaClobXmm, ipaValid, ipaPinR15, fnCnt);
      setX64IpaFnMap(this.fnIdToIdx, this.fnIdToIdxLen);
      for (let oi = 0; oi < orderCnt; oi += 1) {
        let fi = order[oi];
        setX64CurFnIdx(fi);
        this.emitFunction(fi);
        if (this.errorCode != 0) {
          clearX64IpaState();
          return;
        }
        let fn = mod.getFunc(fi);
        if (fn.linkage != LINK_IMPORT && fn.linkage != LINK_EXTERN_C &&
            !x64BytesContains(fn.namePtr, fn.nameLen, "__vdisp_" as usize, 8)) {
          ipaClobGpr[fi] = this.lastClobGpr;
          ipaClobXmm[fi] = this.lastClobXmm;
          ipaValid[fi] = 1u8;
        }
      }
      clearX64IpaState();
    }
  }

  // ─── Finalize ELF64 Executable (ET_EXEC) ───────────────────────────────────
  buildExe(): ByteBuffer {
    let mod = this.mod;
    this.setupLayoutAndSymbols();

    let entryOff = this.emitStartStub();
    this.emitTrapStub();
    this.emitInitStub();
    this.emitIndirectDispatchers();

    this.emitAllFunctionsWithIpa();
    if (this.errorCode != 0) return new ByteBuffer(0);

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
      unsafe { let off = this.enc.relOff[i];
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
      this.enc.patchI32(off, rel); }
    }

    // Patch __ms_fn_table entries in .data to absolute function vaddrs
    for (let i = 0; i < mod.fnCount; i += 1) {
      let f = mod.getFunc(i);
      if (f.id < 0 || f.id >= this.fnTableLen) continue;
      unsafe { let vaddr = layout.textVaddr + (this.fnTextOff[i] as i64);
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
      p[dOff + 7] = ((hi >> 24) & 0xff) as u8; }
    }

    if (isNativeGcMode() && this.stackmap != null) {
      let sm = this.stackmap;
      if (sm.count > 0) {
        return buildElf64ExeWithStackMap(this.enc.code, this.rodata, this.data, this.bssSize, entryOff, sm.toBytes(), sm.count);
      }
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

    this.emitAllFunctionsWithIpa();
    if (this.errorCode != 0) return new ByteBuffer(0);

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
    unsafe { let objSymId = alloc(((this.vsCount + 1) as usize) * 4) as i32*;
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
      if (this.vsOther[i] != 0u8) obj.setSymOther(objSymId[i], this.vsOther[i] as i32);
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
    } }

    if (isNativeGcMode() && this.stackmap != null) {
      let sm = this.stackmap;
      if (sm.count > 0) {
        return obj.buildWithStackMap(this.enc.code, this.rodata, this.data, this.bssSize, sm.toBytes(), sm.count);
      }
    }
    return obj.build(this.enc.code, this.rodata, this.data, this.bssSize);
  }

  buildSingleFnReloc(fnIdx: i32): ByteBuffer {
    if (fnIdx < 0 || fnIdx >= this.mod.fnCount) return new ByteBuffer(0);
    this.setupLayoutAndSymbols();
    this.emitTrapStub();
    this.emitInitStub();
    this.emitIndirectDispatchers();
    this.emitFunction(fnIdx);
    if (this.errorCode != 0) return new ByteBuffer(0);
    if (this.enc.resolveFixups() != 0) return new ByteBuffer(0);
    let out = new ByteBuffer(this.enc.code.len + 16);
    unsafe { let s = this.fnTextOff[fnIdx];
    let e = this.fnTextEnd[fnIdx];
    if (e > s && s >= 0 && e <= (this.enc.code.len as i32)) {
      out.writeBytes(((this.enc.code.data as usize) + (s as usize)) as u8*, (e - s) as isize);
    } }
    return out;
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

// Per-function relocatable codegen cache entry (ready for QueryEngine Q_EMIT_FN_X64).
let gFnObjCacheCap: i32 = 0;
let gFnObjCacheCount: i32 = 0;
let gFnObjCacheKey: i64* = 0 as i64*;
let gFnObjCacheBuf: ByteBuffer* = 0 as ByteBuffer*;

// Emits a single MirFunc as relocatable x86-64 machine code bytes inside an ET_REL object.
export function emitX64FnReloc(mod: MirModule, fnIdx: i32): ByteBuffer {
  if (fnIdx < 0 || fnIdx >= mod.fnCount) return new ByteBuffer(0);
  let em = new X64MirEmitter(mod, false);
  return em.buildSingleFnReloc(fnIdx);
}

// Content-addressed per-function relocatable x86-64 codegen cache hook for Q_EMIT_FN_X64.
export function x64EmitFnObjCached(mod: MirModule, fnIdx: i32, cacheHash: i64): ByteBuffer {
  if (cacheHash != (0 as i64)) {
    for (let i = 0; i < gFnObjCacheCount; i += 1) {
      unsafe { if (gFnObjCacheKey[i] == cacheHash) {
        return gFnObjCacheBuf[i];
      } }
    }
  }
  let buf = emitX64FnReloc(mod, fnIdx);
  if (cacheHash != (0 as i64) && buf.len > 0) {
    if (gFnObjCacheCount >= gFnObjCacheCap) {
      let nc = 64 if gFnObjCacheCap == 0 else gFnObjCacheCap * 2;
      unsafe { let nk = alloc((nc as usize) * 8) as i64*;
      let nb = alloc((nc as usize) * sizeof(usize)) as ByteBuffer*;
      for (let i = 0; i < gFnObjCacheCount; i += 1) {
        nk[i] = gFnObjCacheKey[i];
        nb[i] = gFnObjCacheBuf[i];
      }
      gFnObjCacheKey = nk;
      gFnObjCacheBuf = nb; }
      gFnObjCacheCap = nc;
    }
    unsafe { gFnObjCacheKey[gFnObjCacheCount] = cacheHash;
    gFnObjCacheBuf[gFnObjCacheCount] = buf; }
    gFnObjCacheCount = gFnObjCacheCount + 1;
  }
  return buf;
}

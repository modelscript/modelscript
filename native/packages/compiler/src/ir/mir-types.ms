// SPDX-License-Identifier: AGPL-3.0-or-later
// Canonical SoA Structured SSA MIR — Type kinds, pre-interned primitives,
// 6+1 region kinds, metadata enums, instruction flags, opcodes, and terminators.

// ─── MIR Type Kinds ──────────────────────────────────────────────────────────
export const MIR_TY_VOID: i32 = 0;
export const MIR_TY_BOOL: i32 = 1;
export const MIR_TY_INT: i32 = 2;          // bits=width, lenOrRank=1 if signed else 0
export const MIR_TY_BV: i32 = 3;           // bits=N
export const MIR_TY_LOGIC4: i32 = 4;       // bits=N
export const MIR_TY_F32: i32 = 5;
export const MIR_TY_F64: i32 = 6;
export const MIR_TY_VEC: i32 = 7;          // elemTy, lenOrRank=N (-1 scalable)
export const MIR_TY_PTR: i32 = 8;          // elemTy, addrSpace
export const MIR_TY_SLICE: i32 = 9;        // elemTy, addrSpace
export const MIR_TY_NDVIEW: i32 = 10;      // elemTy, lenOrRank=rank (-1 dyn), addrSpace
export const MIR_TY_STRUCT: i32 = 11;      // extraStart=structIdx
export const MIR_TY_TAGGED_UNION: i32 = 12;// extraStart/extraCount=variant types
export const MIR_TY_REL: i32 = 13;         // extraStart/extraCount=schema types
export const MIR_TY_RNG_KEY: i32 = 14;
export const MIR_TY_LINEAR: i32 = 15;      // elemTy=inner
export const MIR_TY_DYN: i32 = 16;
export const MIR_TY_FN: i32 = 17;          // elemTy=retTy, extraStart/Count=params, addrSpace=cc, bits=effectMask
export const MIR_TY_DIALECT: i32 = 18;     // bits=dialectId, lenOrRank=customTypeId
export const MIR_TY_GCREF: i32 = 19;       // extraStart=structIdx, represents (ref null $t)

// ─── Pre-interned Primitive MirTypeId Constants (0..19) ──────────────────────
export const TY_MIR_VOID: i32 = 0;
export const TY_MIR_BOOL: i32 = 1;
export const TY_MIR_I8: i32 = 2;
export const TY_MIR_U8: i32 = 3;
export const TY_MIR_I16: i32 = 4;
export const TY_MIR_U16: i32 = 5;
export const TY_MIR_I32: i32 = 6;
export const TY_MIR_U32: i32 = 7;
export const TY_MIR_I64: i32 = 8;
export const TY_MIR_U64: i32 = 9;
export const TY_MIR_USIZE: i32 = 10;
export const TY_MIR_F32: i32 = 11;
export const TY_MIR_F64: i32 = 12;
export const TY_MIR_V128: i32 = 13;
export const TY_MIR_F32X4: i32 = 14;
export const TY_MIR_F64X2: i32 = 15;
export const TY_MIR_I32X4: i32 = 16;
export const TY_MIR_PTR_U8: i32 = 17;
export const TY_MIR_RNG_KEY: i32 = 18;
export const TY_MIR_DYN: i32 = 19;
export const TY_MIR_F32X8: i32 = 20;
export const TY_MIR_F64X4: i32 = 21;
export const TY_MIR_I32X8: i32 = 22;
export const TY_MIR_I8X16: i32 = 23;
export const TY_MIR_I16X8: i32 = 24;
export const TY_MIR_I64X2: i32 = 25;
export const TY_MIR_U32X4: i32 = 26;
export const TY_MIR_I64X4: i32 = 27;
export const MIR_PRIM_TYPE_COUNT: i32 = 28;

// ─── 6+1 Structured Region Kinds ─────────────────────────────────────────────
export const REG_SEQ: i32 = 0;
export const REG_PAR_FOR: i32 = 1;
export const REG_SYNC: i32 = 2;
export const REG_REL: i32 = 3;
export const REG_SYMBOLIC: i32 = 4;
export const REG_OPT: i32 = 5;
export const REG_DIALECT: i32 = 6;

// ─── Calling Convention ──────────────────────────────────────────────────────
export const CC_DEFAULT: i32 = 0;
export const CC_C: i32 = 1;
export const CC_WASM: i32 = 2;
export const CC_KERNEL: i32 = 3;
export const CC_INTERRUPT: i32 = 4;
export const CC_SYSV: i32 = 5;
export const CC_WIN64: i32 = 6;
export const CC_STDCALL: i32 = 7;

// ─── Linkage ─────────────────────────────────────────────────────────────────
export const LINK_INTERNAL: i32 = 0;
export const LINK_EXPORT: i32 = 1;
export const LINK_IMPORT: i32 = 2;
export const LINK_EXTERN_C: i32 = 3;
export const LINK_WEAK: i32 = 4;

// ─── Function / Global ABI Attribute Flags ───────────────────────────────────
export const FN_FLAG_NAKED: i32 = 1;
export const FN_FLAG_NORETURN: i32 = 2;
export const FN_FLAG_USED: i32 = 4;
export const FN_FLAG_HIDDEN: i32 = 8;
export const FN_FLAG_VARIADIC: i32 = 16;

// ─── Layout Repr ─────────────────────────────────────────────────────────────
export const REPR_DEFAULT: i32 = 0;
export const REPR_C: i32 = 1;
export const REPR_PACKED: i32 = 2;
export const REPR_MMIO: i32 = 3;

// ─── Address Spaces ──────────────────────────────────────────────────────────
export const AS_GENERIC: i32 = 0;
export const AS_STACK: i32 = 1;
export const AS_HEAP: i32 = 2;
export const AS_ARENA: i32 = 3;
export const AS_GLOBAL: i32 = 4;
export const AS_STORAGE_RO: i32 = 5;
export const AS_STORAGE_RW: i32 = 6;
export const AS_UNIFORM: i32 = 7;
export const AS_WORKGROUP: i32 = 8;
export const AS_PRIVATE: i32 = 9;
export const AS_MMIO: i32 = 10;
export const AS_THREAD_LOCAL: i32 = 11;

// ─── GPU Uniformity ──────────────────────────────────────────────────────────
export const UNIF_WORKGROUP: i32 = 0;
export const UNIF_SUBGROUP: i32 = 1;
export const UNIF_DIVERGENT: i32 = 2;

// ─── Security Lattice Labels ─────────────────────────────────────────────────
export const SEC_PUBLIC: i32 = 0;
export const SEC_SECRET: i32 = 1;
export const SEC_UNTRUSTED: i32 = 2;

// ─── Effect Bitmask ──────────────────────────────────────────────────────────
export const EFF_NONE: i32 = 0;
export const EFF_ALLOC: i32 = 1;
export const EFF_MEM_READ: i32 = 2;
export const EFF_MEM_WRITE: i32 = 4;
export const EFF_IO: i32 = 8;
export const EFF_TRAP: i32 = 16;
export const EFF_ATOMIC: i32 = 32;
export const EFF_BARRIER: i32 = 64;
export const EFF_STOCHASTIC: i32 = 128;
export const EFF_DIVERGE: i32 = 256;
export const EFF_ALL: i32 = 0x1ff;

// ─── Value Flags ─────────────────────────────────────────────────────────────
export const VF_NONE: i32 = 0;
export const VF_NOALIAS: i32 = 1;
export const VF_NOTRAP: i32 = 2;
export const VF_NONZERO: i32 = 4;
export const VF_FINITE: i32 = 8;
export const VF_LINEAR: i32 = 16;
export const VF_CONST: i32 = 32;

// ─── Instruction Flags (u16 packed) ──────────────────────────────────────────
// [0..1]  OverflowMode
export const OVF_WRAP: i32 = 0;
export const OVF_TRAP: i32 = 1;
export const OVF_EXACT: i32 = 2;
// [2..3]  FpMode
export const FP_STRICT: i32 = 0;
export const FP_FINITE: i32 = 1;
export const FP_FAST: i32 = 2;
// [4..5]  FpRound
export const FPR_RNE: i32 = 0;
export const FPR_RTN: i32 = 1;
export const FPR_RTP: i32 = 2;
export const FPR_RTZ: i32 = 3;
// [6]     ConstTime
export const IF_CONST_TIME: i32 = 64;
// [7]     Volatile / MMIO
export const IF_VOLATILE: i32 = 128;
// [8..9]  MemOrder (+ bit 13 for AcqRel)
export const MO_RELAXED: i32 = 0;
export const MO_ACQ: i32 = 1;
export const MO_REL: i32 = 2;
export const MO_SEQ_CST: i32 = 3;
export const MO_ACQ_REL: i32 = 4;
// [10..12] MemScope
export const MS_THREAD: i32 = 0;
export const MS_SUBGROUP: i32 = 1;
export const MS_WORKGROUP: i32 = 2;
export const MS_DEVICE: i32 = 3;
export const MS_SYSTEM: i32 = 4;
// [13]    AcqRel extension bit for MemOrder
export const IF_MO_ACQ_REL: i32 = 8192;
// [14]    Weak CAS flag
export const IF_ATOMIC_WEAK: i32 = 16384;

export function packInstFlags(
  ovf: i32,
  fpMode: i32,
  fpRound: i32,
  constTime: i32,
  isVolatile: i32,
  memOrder: i32,
  memScope: i32
): i32 {
  let f = (ovf & 3);
  f = f | ((fpMode & 3) << 2);
  f = f | ((fpRound & 3) << 4);
  if (constTime != 0) f = f | IF_CONST_TIME;
  if (isVolatile != 0) f = f | IF_VOLATILE;
  if (memOrder == MO_ACQ_REL) f = f | IF_MO_ACQ_REL;
  else f = f | ((memOrder & 3) << 8);
  f = f | ((memScope & 7) << 10);
  return f;
}

export function instOvfMode(flags: i32): i32 { return flags & 3; }
export function instFpMode(flags: i32): i32 { return (flags >> 2) & 3; }
export function instFpRound(flags: i32): i32 { return (flags >> 4) & 3; }
export function instIsConstTime(flags: i32): bool { return (flags & IF_CONST_TIME) != 0; }
export function instIsVolatile(flags: i32): bool { return (flags & IF_VOLATILE) != 0; }
export function instMemOrder(flags: i32): i32 {
  if ((flags & IF_MO_ACQ_REL) != 0) return MO_ACQ_REL;
  return (flags >> 8) & 3;
}
export function instMemScope(flags: i32): i32 { return (flags >> 10) & 7; }
export function instIsAtomicWeak(flags: i32): bool { return (flags & IF_ATOMIC_WEAK) != 0; }

// ─── Proof Certificate Kinds ─────────────────────────────────────────────────
export const CERT_NONE: i32 = 0;
export const CERT_INTERVAL: i32 = 1;
export const CERT_OCTAGON: i32 = 2;
export const CERT_LRA: i32 = 3;
export const CERT_EUF: i32 = 4;
export const CERT_MANUAL: i32 = 5;

// ─── Uncertainty / Distribution Kinds ────────────────────────────────────────
export const DIST_NONE: i32 = 0;
export const DIST_UNIFORM: i32 = 1;
export const DIST_NORMAL: i32 = 2;
export const DIST_BERNOULLI: i32 = 3;
export const DIST_CUSTOM: i32 = 4;

// ─── Comparison Condition Codes (extra on MIR_OP_ICMP / MIR_OP_FCMP) ─────────
export const MIR_CC_EQ: i32 = 0;
export const MIR_CC_NE: i32 = 1;
export const MIR_CC_SLT: i32 = 2;
export const MIR_CC_SLE: i32 = 3;
export const MIR_CC_SGT: i32 = 4;
export const MIR_CC_SGE: i32 = 5;
export const MIR_CC_ULT: i32 = 6;
export const MIR_CC_ULE: i32 = 7;
export const MIR_CC_UGT: i32 = 8;
export const MIR_CC_UGE: i32 = 9;

// ─── Cast Subkinds (extra on MIR_OP_CAST) ────────────────────────────────────
export const CAST_BITCAST: i32 = 0;
export const CAST_SEXT: i32 = 1;
export const CAST_ZEXT: i32 = 2;
export const CAST_TRUNC: i32 = 3;
export const CAST_SITOFP: i32 = 4;
export const CAST_UITOFP: i32 = 5;
export const CAST_FPTOSI: i32 = 6;
export const CAST_FPTOUI: i32 = 7;
export const CAST_FPEXT: i32 = 8;
export const CAST_FPTRUNC: i32 = 9;
export const CAST_PTRTOINT: i32 = 10;
export const CAST_INTTOPTR: i32 = 11;

// ─── Block Terminators ───────────────────────────────────────────────────────
export const TERM_NONE: i32 = 0;
export const TERM_JMP: i32 = 1;
export const TERM_BR: i32 = 2;
export const TERM_SWITCH: i32 = 3;
export const TERM_RET: i32 = 4;
export const TERM_UNREACHABLE: i32 = 5;
export const TERM_YIELD: i32 = 6;

// ─── Instruction Opcodes ─────────────────────────────────────────────────────
export const MIR_OP_NOP: i32 = 0;
export const MIR_OP_CONST_INT: i32 = 1;
export const MIR_OP_CONST_FLOAT: i32 = 2;
export const MIR_OP_CONST_BOOL: i32 = 3;
export const MIR_OP_CONST_NULL: i32 = 4;
export const MIR_OP_STR_ADDR: i32 = 5;
export const MIR_OP_FN_ADDR: i32 = 6;
export const MIR_OP_COPY: i32 = 7;
export const MIR_OP_SELECT: i32 = 8;
export const MIR_OP_SELECT_CT: i32 = 9;

export const MIR_OP_ADD: i32 = 10;
export const MIR_OP_SUB: i32 = 11;
export const MIR_OP_MUL: i32 = 12;
export const MIR_OP_SDIV: i32 = 13;
export const MIR_OP_UDIV: i32 = 14;
export const MIR_OP_SREM: i32 = 15;
export const MIR_OP_UREM: i32 = 16;
export const MIR_OP_AND: i32 = 17;
export const MIR_OP_OR: i32 = 18;
export const MIR_OP_XOR: i32 = 19;
export const MIR_OP_SHL: i32 = 20;
export const MIR_OP_ASHR: i32 = 21;
export const MIR_OP_LSHR: i32 = 22;
export const MIR_OP_NEG: i32 = 23;
export const MIR_OP_BITNOT: i32 = 24;
export const MIR_OP_LNOT: i32 = 25;

export const MIR_OP_FADD: i32 = 30;
export const MIR_OP_FSUB: i32 = 31;
export const MIR_OP_FMUL: i32 = 32;
export const MIR_OP_FDIV: i32 = 33;
export const MIR_OP_FREM: i32 = 34;
export const MIR_OP_FMA: i32 = 35;
export const MIR_OP_FNEG: i32 = 36;

export const MIR_OP_ICMP: i32 = 40;
export const MIR_OP_FCMP: i32 = 41;
export const MIR_OP_CAST: i32 = 45;

export const MIR_OP_STACK_SLOT: i32 = 50;
export const MIR_OP_STACK_LOAD: i32 = 51;
export const MIR_OP_STACK_STORE: i32 = 52;
export const MIR_OP_LOAD: i32 = 53;
export const MIR_OP_STORE: i32 = 54;
export const MIR_OP_FIELD_ADDR: i32 = 55;
export const MIR_OP_INDEX_ADDR: i32 = 56;
export const MIR_OP_GLOBAL_LOAD: i32 = 57;
export const MIR_OP_GLOBAL_STORE: i32 = 58;
export const MIR_OP_GLOBAL_ADDR: i32 = 59;
export const MIR_OP_MEM_COPY: i32 = 60;
export const MIR_OP_MEM_FILL: i32 = 61;
export const MIR_OP_MEM_GROW: i32 = 62;
export const MIR_OP_MEM_ZEROIZE: i32 = 63;

export const MIR_OP_CALL: i32 = 70;
export const MIR_OP_CALL_INDIRECT: i32 = 71;
export const MIR_OP_BUILTIN: i32 = 72;

export const MIR_OP_ATOMIC_LOAD: i32 = 80;
export const MIR_OP_ATOMIC_STORE: i32 = 81;
export const MIR_OP_ATOMIC_RMW: i32 = 82;
export const MIR_OP_ATOMIC_CAS: i32 = 83;
export const MIR_OP_FENCE: i32 = 84;
export const MIR_OP_BARRIER: i32 = 85;
export const MIR_OP_SUBGROUP_OP: i32 = 86;
export const MIR_OP_ND_LOAD: i32 = 87;
export const MIR_OP_ND_STORE: i32 = 88;
export const MIR_OP_VEC_OP: i32 = 89;
export const MIR_OP_LINEAR_MAKE: i32 = 90;
export const MIR_OP_LINEAR_CONSUME: i32 = 91;
export const MIR_OP_PROVED_GUARD: i32 = 92;
export const MIR_OP_GHOST_ASSERT: i32 = 93;
export const MIR_OP_GC_NEW: i32 = 94;       // result=MIR_TY_GCREF(s), extra=structIdx, args=fields
export const MIR_OP_GC_GET: i32 = 95;       // result=fieldTy, extra=fieldIdx, args=[objRef]
export const MIR_OP_GC_SET: i32 = 96;       // result=TY_MIR_VOID, extra=fieldIdx, args=[objRef, val]
export const MIR_OP_DIALECT_OP: i32 = 99;

// ─── MIR_OP_VEC_OP sub-opcodes (instExtra) ───────────────────────────────────
export const VEC_LOAD_128: i32 = 1;
export const VEC_STORE_128: i32 = 2;
export const VEC_SPLAT: i32 = 3;
export const VEC_ADD: i32 = 4;
export const VEC_SUB: i32 = 5;
export const VEC_MUL: i32 = 6;
export const VEC_DIV: i32 = 7;
export const VEC_FMA: i32 = 8;
export const VEC_HADD: i32 = 9;
export const VEC_MASKED_LOAD: i32 = 10;
export const VEC_MASKED_STORE: i32 = 11;
export const VEC_EXTRACT: i32 = 12;
export const VEC_SELECT: i32 = 13;
export const VEC_MIN: i32 = 14;
export const VEC_MAX: i32 = 15;
export const VEC_HMIN: i32 = 16;
export const VEC_HMAX: i32 = 17;
export const VEC_CMP_LT: i32 = 18;
export const VEC_CMP_LE: i32 = 19;
export const VEC_CMP_GT: i32 = 20;
export const VEC_CMP_GE: i32 = 21;
export const VEC_CMP_EQ: i32 = 22;
export const VEC_CMP_NE: i32 = 23;
export const VEC_AND: i32 = 24;
export const VEC_OR: i32 = 25;
export const VEC_XOR: i32 = 26;
export const VEC_LOAD_256: i32 = 27;
export const VEC_STORE_256: i32 = 28;
export const VEC_SEXT: i32 = 29;
export const VEC_ZEXT: i32 = 30;

export function mirVecTyIs256(ty: i32): bool {
  return ty == TY_MIR_F32X8 || ty == TY_MIR_F64X4 || ty == TY_MIR_I32X8 || ty == TY_MIR_I64X4;
}

// ─── MIR_OP_SUBGROUP_OP sub-opcodes (instExtra) ──────────────────────────────
export const SG_REDUCE_ADD_F32: i32 = 1;
export const SG_SHUFFLE_F32: i32 = 2;
export const SG_BALLOT: i32 = 3;
export const SG_REDUCE_MIN_F32: i32 = 4;
export const SG_REDUCE_MAX_F32: i32 = 5;

// ─── Opcode Classification Helpers ───────────────────────────────────────────
export function mirOpIsIntBinary(op: i32): bool {
  return op >= MIR_OP_ADD && op <= MIR_OP_LSHR;
}

export function mirOpIsIntDivRem(op: i32): bool {
  return op == MIR_OP_SDIV || op == MIR_OP_UDIV || op == MIR_OP_SREM || op == MIR_OP_UREM;
}

export function mirOpIsFloatBinary(op: i32): bool {
  return op >= MIR_OP_FADD && op <= MIR_OP_FREM;
}

export function mirOpIsSideEffecting(op: i32): bool {
  return op == MIR_OP_STORE ||
    op == MIR_OP_STACK_STORE ||
    op == MIR_OP_GLOBAL_STORE ||
    op == MIR_OP_MEM_COPY ||
    op == MIR_OP_MEM_FILL ||
    op == MIR_OP_MEM_GROW ||
    op == MIR_OP_MEM_ZEROIZE ||
    op == MIR_OP_ND_STORE ||
    op == MIR_OP_ATOMIC_STORE ||
    op == MIR_OP_ATOMIC_RMW ||
    op == MIR_OP_ATOMIC_CAS ||
    op == MIR_OP_FENCE ||
    op == MIR_OP_BARRIER ||
    op == MIR_OP_SUBGROUP_OP ||
    op == MIR_OP_VEC_OP ||
    op == MIR_OP_CALL ||
    op == MIR_OP_CALL_INDIRECT ||
    op == MIR_OP_BUILTIN ||
    op == MIR_OP_LINEAR_CONSUME ||
    op == MIR_OP_PROVED_GUARD ||
    op == MIR_OP_GHOST_ASSERT ||
    op == MIR_OP_GC_NEW ||
    op == MIR_OP_GC_SET ||
    op == MIR_OP_DIALECT_OP;
}

export function mirOpName(op: i32): u8* {
  switch (op) {
    case MIR_OP_NOP: return "nop" as u8*;
    case MIR_OP_CONST_INT: return "const.int" as u8*;
    case MIR_OP_CONST_FLOAT: return "const.float" as u8*;
    case MIR_OP_CONST_BOOL: return "const.bool" as u8*;
    case MIR_OP_CONST_NULL: return "const.null" as u8*;
    case MIR_OP_STR_ADDR: return "str.addr" as u8*;
    case MIR_OP_FN_ADDR: return "fn.addr" as u8*;
    case MIR_OP_COPY: return "copy" as u8*;
    case MIR_OP_SELECT: return "select" as u8*;
    case MIR_OP_SELECT_CT: return "select.ct" as u8*;
    case MIR_OP_ADD: return "add" as u8*;
    case MIR_OP_SUB: return "sub" as u8*;
    case MIR_OP_MUL: return "mul" as u8*;
    case MIR_OP_SDIV: return "sdiv" as u8*;
    case MIR_OP_UDIV: return "udiv" as u8*;
    case MIR_OP_SREM: return "srem" as u8*;
    case MIR_OP_UREM: return "urem" as u8*;
    case MIR_OP_AND: return "and" as u8*;
    case MIR_OP_OR: return "or" as u8*;
    case MIR_OP_XOR: return "xor" as u8*;
    case MIR_OP_SHL: return "shl" as u8*;
    case MIR_OP_ASHR: return "ashr" as u8*;
    case MIR_OP_LSHR: return "lshr" as u8*;
    case MIR_OP_NEG: return "neg" as u8*;
    case MIR_OP_BITNOT: return "bitnot" as u8*;
    case MIR_OP_LNOT: return "lnot" as u8*;
    case MIR_OP_FADD: return "fadd" as u8*;
    case MIR_OP_FSUB: return "fsub" as u8*;
    case MIR_OP_FMUL: return "fmul" as u8*;
    case MIR_OP_FDIV: return "fdiv" as u8*;
    case MIR_OP_FREM: return "frem" as u8*;
    case MIR_OP_FMA: return "fma" as u8*;
    case MIR_OP_FNEG: return "fneg" as u8*;
    case MIR_OP_ICMP: return "icmp" as u8*;
    case MIR_OP_FCMP: return "fcmp" as u8*;
    case MIR_OP_CAST: return "cast" as u8*;
    case MIR_OP_STACK_SLOT: return "stack.slot" as u8*;
    case MIR_OP_STACK_LOAD: return "stack.load" as u8*;
    case MIR_OP_STACK_STORE: return "stack.store" as u8*;
    case MIR_OP_LOAD: return "load" as u8*;
    case MIR_OP_STORE: return "store" as u8*;
    case MIR_OP_FIELD_ADDR: return "field.addr" as u8*;
    case MIR_OP_INDEX_ADDR: return "index.addr" as u8*;
    case MIR_OP_GLOBAL_LOAD: return "global.load" as u8*;
    case MIR_OP_GLOBAL_STORE: return "global.store" as u8*;
    case MIR_OP_GLOBAL_ADDR: return "global.addr" as u8*;
    case MIR_OP_MEM_COPY: return "mem.copy" as u8*;
    case MIR_OP_MEM_FILL: return "mem.fill" as u8*;
    case MIR_OP_MEM_GROW: return "mem.grow" as u8*;
    case MIR_OP_MEM_ZEROIZE: return "mem.zeroize" as u8*;
    case MIR_OP_CALL: return "call" as u8*;
    case MIR_OP_CALL_INDIRECT: return "call.indirect" as u8*;
    case MIR_OP_BUILTIN: return "builtin" as u8*;
    case MIR_OP_ATOMIC_LOAD: return "atomic.load" as u8*;
    case MIR_OP_ATOMIC_STORE: return "atomic.store" as u8*;
    case MIR_OP_ATOMIC_RMW: return "atomic.rmw" as u8*;
    case MIR_OP_ATOMIC_CAS: return "atomic.cas" as u8*;
    case MIR_OP_FENCE: return "fence" as u8*;
    case MIR_OP_BARRIER: return "barrier" as u8*;
    case MIR_OP_SUBGROUP_OP: return "subgroup.op" as u8*;
    case MIR_OP_ND_LOAD: return "nd.load" as u8*;
    case MIR_OP_ND_STORE: return "nd.store" as u8*;
    case MIR_OP_VEC_OP: return "vec.op" as u8*;
    case MIR_OP_LINEAR_MAKE: return "linear.make" as u8*;
    case MIR_OP_LINEAR_CONSUME: return "linear.consume" as u8*;
    case MIR_OP_PROVED_GUARD: return "proved.guard" as u8*;
    case MIR_OP_GHOST_ASSERT: return "ghost.assert" as u8*;
    case MIR_OP_GC_NEW: return "gc.new" as u8*;
    case MIR_OP_GC_GET: return "gc.get" as u8*;
    case MIR_OP_GC_SET: return "gc.set" as u8*;
    case MIR_OP_DIALECT_OP: return "dialect.op" as u8*;
    default: return "nop" as u8*;
  }
}

export function mirRegionKindName(kind: i32): u8* {
  switch (kind) {
    case REG_SEQ: return "seq" as u8*;
    case REG_PAR_FOR: return "par.for" as u8*;
    case REG_SYNC: return "sync" as u8*;
    case REG_REL: return "rel" as u8*;
    case REG_SYMBOLIC: return "symbolic" as u8*;
    case REG_OPT: return "opt" as u8*;
    case REG_DIALECT: return "dialect" as u8*;
    default: return "seq" as u8*;
  }
}

export function mirLinkageName(l: i32): u8* {
  switch (l) {
    case LINK_EXPORT: return "export" as u8*;
    case LINK_IMPORT: return "import" as u8*;
    case LINK_EXTERN_C: return "extern_c" as u8*;
    case LINK_WEAK: return "weak" as u8*;
    default: return "internal" as u8*;
  }
}

export function mirCcName(cc: i32): u8* {
  switch (cc) {
    case CC_C: return "c" as u8*;
    case CC_WASM: return "wasm" as u8*;
    case CC_KERNEL: return "kernel" as u8*;
    case CC_INTERRUPT: return "interrupt" as u8*;
    case CC_SYSV: return "sysv" as u8*;
    case CC_WIN64: return "win64" as u8*;
    case CC_STDCALL: return "stdcall" as u8*;
    default: return "default" as u8*;
  }
}

export function mirUnifName(u: i32): u8* {
  switch (u) {
    case UNIF_SUBGROUP: return "sg" as u8*;
    case UNIF_DIVERGENT: return "div" as u8*;
    default: return "wg" as u8*;
  }
}

export function mirTypeKindName(kind: i32): u8* {
  switch (kind) {
    case MIR_TY_VOID: return "void" as u8*;
    case MIR_TY_BOOL: return "bool" as u8*;
    case MIR_TY_INT: return "int" as u8*;
    case MIR_TY_BV: return "bv" as u8*;
    case MIR_TY_LOGIC4: return "logic4" as u8*;
    case MIR_TY_F32: return "f32" as u8*;
    case MIR_TY_F64: return "f64" as u8*;
    case MIR_TY_VEC: return "vec" as u8*;
    case MIR_TY_PTR: return "ptr" as u8*;
    case MIR_TY_SLICE: return "slice" as u8*;
    case MIR_TY_NDVIEW: return "ndview" as u8*;
    case MIR_TY_STRUCT: return "struct" as u8*;
    case MIR_TY_TAGGED_UNION: return "union" as u8*;
    case MIR_TY_REL: return "rel" as u8*;
    case MIR_TY_RNG_KEY: return "rng.key" as u8*;
    case MIR_TY_LINEAR: return "linear" as u8*;
    case MIR_TY_DYN: return "dyn" as u8*;
    case MIR_TY_FN: return "fn" as u8*;
    case MIR_TY_DIALECT: return "dialect" as u8*;
    case MIR_TY_GCREF: return "gcref" as u8*;
    default: return "void" as u8*;
  }
}

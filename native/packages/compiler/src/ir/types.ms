// SPDX-License-Identifier: AGPL-3.0-or-later
// Core semantic type system IDs, pointer helpers, and symbol/check structs.
import { alloc } from "@modelscript/std/mem/arena";
import { AstNode } from "./ast";

export const TY_VOID: i32 = 0;
export const TY_I32: i32 = 1;
export const TY_U8: i32 = 2;
export const TY_BOOL: i32 = 3;
export const TY_USIZE: i32 = 4;
export const TY_U32: i32 = 5;
export const TY_F64: i32 = 6;
export const TY_PTR_U8: i32 = 7;
export const TY_PTR_I32: i32 = 8;
export const TY_PTR_F64: i32 = 9;
export const TY_I64: i32 = 10;
export const TY_F32: i32 = 11;
export const TY_PTR_I64: i32 = 12;
export const TY_PTR_F32: i32 = 13;
export const TY_I8: i32 = 14;
export const TY_I16: i32 = 15;
export const TY_U16: i32 = 16;
export const TY_U64: i32 = 17;
export const TY_STR: i32 = 18;
export const TY_NULL: i32 = 19;
export const TY_NEVER: i32 = 20;
export const TY_V128: i32 = 21;
export const TY_F32X4: i32 = 22;
export const TY_F64X2: i32 = 23;
export const TY_I32X4: i32 = 24;
export const TY_F16: i32 = 25;
export const TY_BF16: i32 = 26;
export const TY_I128: i32 = 27;
export const TY_U128: i32 = 28;
export const TY_ERROR: i32 = 99;
export const TY_STRUCT_BASE: i32 = 100;
export const TY_PTR_TAG: i32 = 10000;
export const TY_NEWTYPE_BASE: i32 = 50000;
export const TY_NEWTYPE_LIMIT: i32 = 60000;
export const TY_COMPOUND_BASE: i32 = 0x04000000;
export const TY_COMPOUND_LIMIT: i32 = 0x08000000;
export const TY_PTR_OF_OPT_BIT: i32 = 0x10000000;
export const TY_OPT_BIT: i32 = 0x20000000;
export const TY_OPT_TAG: i32 = TY_OPT_BIT;

const COMPOUND_PTR: i32 = 1;
const COMPOUND_OPT: i32 = 2;
const COMPOUND_FN: i32 = 3;
const COMPOUND_UNIT_F64: i32 = 4;
const COMPOUND_UNIT_F32: i32 = 5;
const COMPOUND_ARRAY: i32 = 6;
const COMPOUND_RO_PTR: i32 = 7;
const COMPOUND_FAM: i32 = 8;

let gCompoundKind: usize = 0;
let gCompoundInner: usize = 0;
let gCompoundCount: i32 = 0;
let gCompoundCap: i32 = 0;

let gFnParamTypes: usize = 0;
let gFnParamCounts: usize = 0;
let gFnRetTypes: usize = 0;
let gFnSigCount: i32 = 0;
let gFnSigCap: i32 = 0;

let gArrElemTypes: usize = 0;
let gArrLens: usize = 0;
let gArrCount: i32 = 0;
let gArrCap: i32 = 0;

// Builtin intrinsic call IDs stored in `AstNode.resolvedIdx` (negative to distinguish from Wasm fn indices).
export const BUILTIN_LOAD: i32 = -2;
export const BUILTIN_STORE: i32 = -3;
export const BUILTIN_CHANGETYPE: i32 = -4;
export const BUILTIN_MEM_GROW: i32 = -5;
export const BUILTIN_SYMBOLIC: i32 = -10;
export const BUILTIN_ATOMIC_LOAD: i32 = -20;
export const BUILTIN_ATOMIC_STORE: i32 = -21;
export const BUILTIN_ATOMIC_CAS: i32 = -22;
export const BUILTIN_ATOMIC_ADD: i32 = -23;
export const BUILTIN_FENCE: i32 = -24;
export const BUILTIN_ATOMIC_WAIT: i32 = -25;
export const BUILTIN_ATOMIC_NOTIFY: i32 = -26;
export const BUILTIN_THREAD_YIELD: i32 = -27;
export const BUILTIN_THREAD_SPAWN: i32 = -28;
// Legacy alias kept for check/exprs.ms (threadSpawn -> -28)
export const BUILTIN_CALL_INDIRECT: i32 = BUILTIN_THREAD_SPAWN;
export const BUILTIN_MEM_COPY: i32 = -30;
export const BUILTIN_MEM_FILL: i32 = -31;
export const BUILTIN_THREAD_ID_Z: i32 = -32;
export const BUILTIN_WORKGROUP_ID_X: i32 = -33;
export const BUILTIN_LOCAL_ID_X: i32 = -34;
export const BUILTIN_SUBGROUP_ID: i32 = -35;
export const BUILTIN_WORKGROUP_BARRIER: i32 = -36;
export const BUILTIN_SUBGROUP_REDUCE_ADD_F32: i32 = -37;
export const BUILTIN_SUBGROUP_SHUFFLE_F32: i32 = -38;
export const BUILTIN_WORKGROUP_LOAD_F32: i32 = -39;
export const BUILTIN_WORKGROUP_STORE_F32: i32 = -40;
export const BUILTIN_MS_SYM_PTR: i32 = -41;
export const BUILTIN_MS_SYM_COUNT: i32 = -42;
export const BUILTIN_MS_PROP_PTR: i32 = -43;
export const BUILTIN_MS_PROP_COUNT: i32 = -44;
export const BUILTIN_ATOMIC_XCHG: i32 = -45;
export const BUILTIN_ATOMIC_AND: i32 = -46;
export const BUILTIN_ATOMIC_OR: i32 = -47;
export const BUILTIN_ATOMIC_XOR: i32 = -48;
export const BUILTIN_ATOMIC_SUB: i32 = -49;
export const BUILTIN_ATOMIC_MIN: i32 = -50;
export const BUILTIN_ATOMIC_MAX: i32 = -51;
export const BUILTIN_ATOMIC_WAIT64: i32 = -52;
export const BUILTIN_SUBGROUP_BALLOT: i32 = -53;
export const BUILTIN_THREAD_ID: i32 = -54;
export const BUILTIN_CALL_INDIRECT1: i32 = -55;
export const BUILTIN_CALL_INDIRECT_RANGE: i32 = -56;
export const BUILTIN_VOLATILE_LOAD: i32 = -60;
export const BUILTIN_VOLATILE_STORE: i32 = -61;
export const BUILTIN_IO_BARRIER: i32 = -62;
export const BUILTIN_INB: i32 = -63;
export const BUILTIN_OUTB: i32 = -64;
export const BUILTIN_CLI: i32 = -65;
export const BUILTIN_STI: i32 = -66;
export const BUILTIN_HLT: i32 = -67;
export const BUILTIN_READ_CR3: i32 = -68;
export const BUILTIN_WRITE_CR3: i32 = -69;
export const BUILTIN_INVLPG: i32 = -70;
export const BUILTIN_RDMSR: i32 = -71;
export const BUILTIN_WRMSR: i32 = -72;
export const BUILTIN_RDTSC: i32 = -73;
export const BUILTIN_LIDT: i32 = -74;
export const BUILTIN_LGDT: i32 = -75;
export const BUILTIN_FN_ADDR: i32 = -76;
export const BUILTIN_SET_BASEPRI: i32 = -77;
export const BUILTIN_INT_TRIGGER: i32 = -78;
export const BUILTIN_LTR: i32 = -79;
export const BUILTIN_INL: i32 = -80;
export const BUILTIN_OUTL: i32 = -81;
export const BUILTIN_READ_CR2: i32 = -82;
export const BUILTIN_INW: i32 = -83;
export const BUILTIN_OUTW: i32 = -84;
export const BUILTIN_SYSCALL: i32 = -85;
export const BUILTIN_TARGET_MODE: i32 = -86;
export const BUILTIN_CALL_PTR: i32 = -87;
export const BUILTIN_EMBED_BYTES: i32 = -88;
export const BUILTIN_STACK_ALLOC: i32 = -89;
export const BUILTIN_STATIC_ASSERT: i32 = -90;
export const BUILTIN_TRAP: i32 = -91;
export const BUILTIN_THREAD_ID_X: i32 = -92;
export const BUILTIN_THREAD_ID_Y: i32 = -93;
export const BUILTIN_ATOMIC_CAS_WEAK: i32 = -94;
export const BUILTIN_INLINE_ASM: i32 = -95;
export const BUILTIN_VA_START: i32 = -230;
export const BUILTIN_VA_ARG: i32 = -231;
export const BUILTIN_VA_END: i32 = -232;
export const BUILTIN_SETJMP: i32 = -233;
export const BUILTIN_LONGJMP: i32 = -234;

// Wasm 128-bit SIMD builtin intrinsic IDs stored in `AstNode.resolvedIdx`.
export const BUILTIN_SIMD_LOAD128: i32 = -100;
export const BUILTIN_SIMD_STORE128: i32 = -101;
export const BUILTIN_F32X4_SPLAT: i32 = -102;
export const BUILTIN_F32X4_ADD: i32 = -103;
export const BUILTIN_F32X4_SUB: i32 = -104;
export const BUILTIN_F32X4_MUL: i32 = -105;
export const BUILTIN_F32X4_DIV: i32 = -106;
export const BUILTIN_F32X4_MIN: i32 = -107;
export const BUILTIN_F32X4_MAX: i32 = -108;
export const BUILTIN_F32X4_EXTRACT: i32 = -109;
export const BUILTIN_F64X2_SPLAT: i32 = -110;
export const BUILTIN_F64X2_ADD: i32 = -111;
export const BUILTIN_F64X2_SUB: i32 = -112;
export const BUILTIN_F64X2_MUL: i32 = -113;
export const BUILTIN_F64X2_DIV: i32 = -114;
export const BUILTIN_F64X2_EXTRACT: i32 = -115;
export const BUILTIN_I32X4_SPLAT: i32 = -116;
export const BUILTIN_I32X4_ADD: i32 = -117;
export const BUILTIN_I32X4_SUB: i32 = -118;
export const BUILTIN_I32X4_MUL: i32 = -119;
export const BUILTIN_I32X4_AND: i32 = -120;
export const BUILTIN_I32X4_OR: i32 = -121;
export const BUILTIN_I32X4_XOR: i32 = -122;
export const BUILTIN_I32X4_EXTRACT: i32 = -123;
export const BUILTIN_V128_AND: i32 = -124;
export const BUILTIN_V128_OR: i32 = -125;
export const BUILTIN_V128_XOR: i32 = -126;
export const BUILTIN_V128_NOT: i32 = -127;

// Scalar hardware floating-point math intrinsics (Wave 1A).
export const BUILTIN_F64_SQRT: i32 = -140;
export const BUILTIN_F64_FLOOR: i32 = -141;
export const BUILTIN_F64_CEIL: i32 = -142;
export const BUILTIN_F64_NEAREST: i32 = -143;
export const BUILTIN_F64_TRUNC: i32 = -144;
export const BUILTIN_F64_ABS: i32 = -145;
export const BUILTIN_F64_MIN: i32 = -146;
export const BUILTIN_F64_MAX: i32 = -147;
export const BUILTIN_F64_COPYSIGN: i32 = -148;
export const BUILTIN_F32_SQRT: i32 = -149;
export const BUILTIN_F32_FLOOR: i32 = -150;
export const BUILTIN_F32_CEIL: i32 = -151;
export const BUILTIN_F32_NEAREST: i32 = -152;
export const BUILTIN_F32_TRUNC: i32 = -153;
export const BUILTIN_F32_ABS: i32 = -154;
export const BUILTIN_F32_MIN: i32 = -155;
export const BUILTIN_F32_MAX: i32 = -156;
export const BUILTIN_F32_COPYSIGN: i32 = -157;

// SIMD floating-point math extensions (Wave 1A).
export const BUILTIN_F32X4_SQRT: i32 = -170;
export const BUILTIN_F32X4_ABS: i32 = -171;
export const BUILTIN_F32X4_NEG: i32 = -172;
export const BUILTIN_F64X2_SQRT: i32 = -173;
export const BUILTIN_F64X2_ABS: i32 = -174;
export const BUILTIN_F64X2_NEG: i32 = -175;

// Extended hardware SIMD builtins (Wave 9A).
export const BUILTIN_F64X2_MIN: i32 = -176;
export const BUILTIN_F64X2_MAX: i32 = -177;
export const BUILTIN_F64X2_FLOOR: i32 = -178;
export const BUILTIN_F64X2_CEIL: i32 = -179;
export const BUILTIN_F64X2_TRUNC: i32 = -180;
export const BUILTIN_F64X2_NEAREST: i32 = -181;
export const BUILTIN_F32X4_FLOOR: i32 = -182;
export const BUILTIN_F32X4_CEIL: i32 = -183;
export const BUILTIN_F32X4_TRUNC: i32 = -184;
export const BUILTIN_F32X4_NEAREST: i32 = -185;
export const BUILTIN_I32X4_MIN_S: i32 = -186;
export const BUILTIN_I32X4_MAX_S: i32 = -187;
export const BUILTIN_I32X4_ABS: i32 = -188;
export const BUILTIN_I32X4_NEG: i32 = -189;
export const BUILTIN_THREAD_JOIN: i32 = -190;
export const BUILTIN_SELECT_CT_I32: i32 = -191;
export const BUILTIN_MEM_ZEROIZE: i32 = -192;
export const BUILTIN_CT_DECLASSIFY_I32: i32 = -193;

// Reserved -194..-199 for Wave 2 comptime type traits & region hooks.
export const BUILTIN_MIR_SP_SAVE: i32 = -194;
export const BUILTIN_MIR_SP_RESTORE: i32 = -195;

// GPU 2D/3D workgroup/thread indexing & subgroup builtins (Wave 2D).
export const BUILTIN_LOCAL_ID_Y: i32 = -210;
export const BUILTIN_LOCAL_ID_Z: i32 = -211;
export const BUILTIN_WORKGROUP_ID_Y: i32 = -212;
export const BUILTIN_WORKGROUP_ID_Z: i32 = -213;
export const BUILTIN_NUM_WORKGROUPS_X: i32 = -214;
export const BUILTIN_NUM_WORKGROUPS_Y: i32 = -215;
export const BUILTIN_NUM_WORKGROUPS_Z: i32 = -216;
export const BUILTIN_SUBGROUP_SIZE: i32 = -217;
export const BUILTIN_SUBGROUP_INVOCATION_ID: i32 = -218;

// Bit-manipulation & rotate builtins (Wave 1B idiom recognition).
export const BUILTIN_POPCNT32: i32 = -220;
export const BUILTIN_POPCNT64: i32 = -221;
export const BUILTIN_CTZ32: i32 = -222;
export const BUILTIN_CTZ64: i32 = -223;
export const BUILTIN_CLZ32: i32 = -224;
export const BUILTIN_CLZ64: i32 = -225;
export const BUILTIN_ROTL32: i32 = -226;
export const BUILTIN_ROTL64: i32 = -227;
export const BUILTIN_ROTR32: i32 = -228;
export const BUILTIN_ROTR64: i32 = -229;

export function isSimdVecType(ty: i32): bool {
  return ty == TY_V128 || ty == TY_F32X4 || ty == TY_F64X2 || ty == TY_I32X4;
}

export function isHalfFloatType(ty: i32): bool {
  return ty == TY_F16 || ty == TY_BF16;
}

export function isInt128Type(ty: i32): bool {
  return ty == TY_I128 || ty == TY_U128;
}

export function isNewtypeId(ty: i32): bool {
  return ty >= TY_NEWTYPE_BASE && ty < TY_NEWTYPE_LIMIT;
}

export function isStructId(ty: i32): bool {
  return ty >= TY_STRUCT_BASE && ty < TY_PTR_TAG;
}

function isCompoundType(ty: i32): bool {
  return ty >= TY_COMPOUND_BASE && ty < TY_COMPOUND_LIMIT;
}

export function internCompoundType(kind: i32, inner: i32): i32 {
  unsafe { let kinds = gCompoundKind as i32*;
  let inners = gCompoundInner as i32*;
  let i = 0;
  while (i < gCompoundCount) {
    if (kinds[i] == kind && inners[i] == inner) {
      return TY_COMPOUND_BASE + i;
    }
    i += 1;
  }
  if (gCompoundCount >= gCompoundCap) {
    let newCap = gCompoundCap * 2 if gCompoundCap > 0 else 64;
    let newKinds = alloc((newCap * 4) as usize);
    let newInners = alloc((newCap * 4) as usize);
    let j = 0;
    while (j < gCompoundCount) {
      (newKinds as i32*)[j] = kinds[j];
      (newInners as i32*)[j] = inners[j];
      j += 1;
    }
    gCompoundKind = newKinds;
    gCompoundInner = newInners;
    gCompoundCap = newCap;
    kinds = newKinds as i32*;
    inners = newInners as i32*;
  }
  let idx = gCompoundCount;
  kinds[idx] = kind;
  inners[idx] = inner;
  gCompoundCount = idx + 1;
  return TY_COMPOUND_BASE + idx; }
}

export function compoundTypeKind(ty: i32): i32 {
  let idx = ty - TY_COMPOUND_BASE;
  if (idx < 0 || idx >= gCompoundCount) return 0;
  unsafe { return (gCompoundKind as i32*)[idx]; }
}

export function compoundTypeInner(ty: i32): i32 {
  let idx = ty - TY_COMPOUND_BASE;
  if (idx < 0 || idx >= gCompoundCount) return TY_ERROR;
  unsafe { return (gCompoundInner as i32*)[idx]; }
}

export function internFnType(paramTypesPtr: usize, paramCount: i32, retType: i32): i32 {
  unsafe { let pts = gFnParamTypes as usize*;
  let pcs = gFnParamCounts as i32*;
  let rts = gFnRetTypes as i32*;
  let pArr = paramTypesPtr as i32*;
  let i = 0;
  while (i < gFnSigCount) {
    if (pcs[i] == paramCount && rts[i] == retType) {
      let existing = pts[i] as i32*;
      let matchAll = true;
      let j = 0;
      while (j < paramCount) {
        if (existing[j] != pArr[j]) {
          matchAll = false;
          break;
        }
        j += 1;
      }
      if (matchAll) return internCompoundType(COMPOUND_FN, i);
    }
    i += 1;
  }
  if (gFnSigCount >= gFnSigCap) {
    let newCap = gFnSigCap * 2 if gFnSigCap > 0 else 64;
    let newPts = alloc((newCap * 8) as usize);
    let newPcs = alloc((newCap * 4) as usize);
    let newRts = alloc((newCap * 4) as usize);
    let j = 0;
    while (j < gFnSigCount) {
      (newPts as usize*)[j] = pts[j];
      (newPcs as i32*)[j] = pcs[j];
      (newRts as i32*)[j] = rts[j];
      j += 1;
    }
    gFnParamTypes = newPts;
    gFnParamCounts = newPcs;
    gFnRetTypes = newRts;
    gFnSigCap = newCap;
    pts = newPts as usize*;
    pcs = newPcs as i32*;
    rts = newRts as i32*;
  }
  let copiedPtr: usize = 0;
  if (paramCount > 0) {
    copiedPtr = alloc((paramCount * 4) as usize);
    let cp = copiedPtr as i32*;
    let k = 0;
    while (k < paramCount) {
      cp[k] = pArr[k];
      k += 1;
    }
  }
  let idx = gFnSigCount;
  pts[idx] = copiedPtr;
  pcs[idx] = paramCount;
  rts[idx] = retType;
  gFnSigCount = idx + 1;
  return internCompoundType(COMPOUND_FN, idx); }
}

export function isFnType(ty: i32): bool {
  return isCompoundType(ty) && compoundTypeKind(ty) == COMPOUND_FN;
}

export function fnTypeParamCount(ty: i32): i32 {
  if (!isFnType(ty)) return 0;
  let sigIdx = compoundTypeInner(ty);
  if (sigIdx < 0 || sigIdx >= gFnSigCount) return 0;
  unsafe { return (gFnParamCounts as i32*)[sigIdx]; }
}

export function fnTypeParamAt(ty: i32, idx: i32): i32 {
  if (!isFnType(ty)) return TY_ERROR;
  let sigIdx = compoundTypeInner(ty);
  if (sigIdx < 0 || sigIdx >= gFnSigCount) return TY_ERROR;
  unsafe { let cnt = (gFnParamCounts as i32*)[sigIdx];
  if (idx < 0 || idx >= cnt) return TY_ERROR;
  let pt = (gFnParamTypes as usize*)[sigIdx] as i32*;
  return pt[idx]; }
}

export function fnTypeRetType(ty: i32): i32 {
  if (!isFnType(ty)) return TY_ERROR;
  let sigIdx = compoundTypeInner(ty);
  if (sigIdx < 0 || sigIdx >= gFnSigCount) return TY_ERROR;
  unsafe { return (gFnRetTypes as i32*)[sigIdx]; }
}

export function makeUnitType(baseTy: i32, dim: i32): i32 {
  if (dim == 0) return baseTy;
  if (baseTy == TY_F32) return internCompoundType(COMPOUND_UNIT_F32, dim);
  return internCompoundType(COMPOUND_UNIT_F64, dim);
}

export function isUnitType(ty: i32): bool {
  if (!isCompoundType(ty)) return false;
  let k = compoundTypeKind(ty);
  return k == COMPOUND_UNIT_F64 || k == COMPOUND_UNIT_F32;
}

export function unitBaseType(ty: i32): i32 {
  if (!isCompoundType(ty)) return ty;
  switch (compoundTypeKind(ty)) {
    case COMPOUND_UNIT_F64: return TY_F64;
    case COMPOUND_UNIT_F32: return TY_F32;
    default: return ty;
  }
}

export function unitDim(ty: i32): i32 {
  if (!isUnitType(ty)) return 0;
  return compoundTypeInner(ty);
}

export function internArrayType(elemType: i32, len: i32): i32 {
  unsafe { let elems = gArrElemTypes as i32*;
  let lens = gArrLens as i32*;
  let i = 0;
  while (i < gArrCount) {
    if (elems[i] == elemType && lens[i] == len) {
      return internCompoundType(COMPOUND_ARRAY, i);
    }
    i += 1;
  }
  if (gArrCount >= gArrCap) {
    let newCap = gArrCap * 2 if gArrCap > 0 else 64;
    let newElems = alloc((newCap * 4) as usize);
    let newLens = alloc((newCap * 4) as usize);
    let j = 0;
    while (j < gArrCount) {
      (newElems as i32*)[j] = elems[j];
      (newLens as i32*)[j] = lens[j];
      j += 1;
    }
    gArrElemTypes = newElems;
    gArrLens = newLens;
    gArrCap = newCap;
    elems = newElems as i32*;
    lens = newLens as i32*;
  }
  let idx = gArrCount;
  elems[idx] = elemType;
  lens[idx] = len;
  gArrCount = idx + 1;
  return internCompoundType(COMPOUND_ARRAY, idx); }
}

export function isArrayType(ty: i32): bool {
  return isCompoundType(ty) && compoundTypeKind(ty) == COMPOUND_ARRAY;
}

export function arrayElemType(ty: i32): i32 {
  if (!isArrayType(ty)) return TY_ERROR;
  let idx = compoundTypeInner(ty);
  if (idx < 0 || idx >= gArrCount) return TY_ERROR;
  unsafe { return (gArrElemTypes as i32*)[idx]; }
}

export function arrayLen(ty: i32): i32 {
  if (!isArrayType(ty)) return 0;
  let idx = compoundTypeInner(ty);
  if (idx < 0 || idx >= gArrCount) return 0;
  unsafe { return (gArrLens as i32*)[idx]; }
}

export function isFamType(ty: i32): bool {
  return isCompoundType(ty) && compoundTypeKind(ty) == COMPOUND_FAM;
}

export function famElemType(ty: i32): i32 {
  if (isFamType(ty)) return compoundTypeInner(ty);
  return TY_U8;
}

export function makeFamType(elem: i32): i32 {
  if (elem == TY_ERROR) return TY_ERROR;
  return internCompoundType(COMPOUND_FAM, elem);
}

export function isReadonlyPtr(ty: i32): bool {
  if (isNullableType(ty)) return false;
  return isCompoundType(ty) && compoundTypeKind(ty) == COMPOUND_RO_PTR;
}

export function isTypedPtr(ty: i32): bool {
  if (isNullableType(ty)) return false;
  if (isCompoundType(ty)) {
    let ck = compoundTypeKind(ty);
    return ck == COMPOUND_PTR || ck == COMPOUND_RO_PTR;
  }
  return (
    ty == TY_PTR_U8 ||
    ty == TY_PTR_I32 ||
    ty == TY_PTR_F64 ||
    ty == TY_PTR_I64 ||
    ty == TY_PTR_F32 ||
    (ty & TY_PTR_OF_OPT_BIT) != 0 ||
    (ty >= TY_PTR_TAG && ty < TY_NEWTYPE_BASE) ||
    (ty >= TY_NEWTYPE_LIMIT && ty < TY_COMPOUND_BASE)
  );
}

export function isPtrType(ty: i32): bool {
  return ty == TY_USIZE || isTypedPtr(ty);
}

export function isNullableType(ty: i32): bool {
  if (ty == TY_ERROR) return false;
  if ((ty & TY_OPT_BIT) != 0) return true;
  if (isCompoundType(ty)) return compoundTypeKind(ty) == COMPOUND_OPT;
  return false;
}

export function makeNullableType(inner: i32): i32 {
  if (inner == TY_ERROR) return TY_ERROR;
  if (isNullableType(inner)) return inner;
  if (isCompoundType(inner)) return internCompoundType(COMPOUND_OPT, inner);
  return inner | TY_OPT_BIT;
}

export function unwrapNullable(ty: i32): i32 {
  if (ty == TY_ERROR) return TY_ERROR;
  if ((ty & TY_OPT_BIT) != 0) return ty - TY_OPT_BIT;
  if (isCompoundType(ty) && compoundTypeKind(ty) == COMPOUND_OPT) {
    return compoundTypeInner(ty);
  }
  return ty;
}

export function ptrElemType(ty: i32): i32 {
  if (isNullableType(ty)) return TY_I32;
  if (isCompoundType(ty)) {
    let ck = compoundTypeKind(ty);
    if (ck == COMPOUND_PTR || ck == COMPOUND_RO_PTR) return compoundTypeInner(ty);
    return TY_I32;
  }
  if ((ty & TY_PTR_OF_OPT_BIT) != 0) return TY_OPT_BIT | (ty - TY_PTR_OF_OPT_BIT);
  if (ty >= TY_STRUCT_BASE && ty < TY_PTR_TAG) return ty;
  switch (ty) {
    case TY_PTR_U8: return TY_U8;
    case TY_PTR_F64: return TY_F64;
    case TY_PTR_I64: return TY_I64;
    case TY_PTR_F32: return TY_F32;
    default: break;
  }
  if ((ty >= TY_PTR_TAG && ty < TY_NEWTYPE_BASE) || (ty >= TY_NEWTYPE_LIMIT && ty < TY_COMPOUND_BASE)) return ty - TY_PTR_TAG;
  return TY_I32;
}

export function makeReadonlyPtrType(inner: i32): i32 {
  if (inner == TY_ERROR) return TY_ERROR;
  return internCompoundType(COMPOUND_RO_PTR, inner);
}

export function makePtrType(inner: i32): i32 {
  if (inner == TY_ERROR) return TY_ERROR;
  if (isNullableType(inner)) {
    let u = unwrapNullable(inner);
    if (u < TY_COMPOUND_BASE && (u & TY_PTR_OF_OPT_BIT) == 0) {
      return TY_PTR_OF_OPT_BIT | u;
    }
    return internCompoundType(COMPOUND_PTR, inner);
  }
  if (
    (inner & TY_PTR_OF_OPT_BIT) != 0 ||
    isCompoundType(inner) ||
    inner >= TY_NEWTYPE_BASE - TY_PTR_TAG
  ) {
    return internCompoundType(COMPOUND_PTR, inner);
  }
  switch (inner) {
    case TY_U8: return TY_PTR_U8;
    case TY_F64: return TY_PTR_F64;
    case TY_I64: return TY_PTR_I64;
    case TY_F32: return TY_PTR_F32;
    case TY_I32: return TY_PTR_I32;
    default: return TY_PTR_TAG + inner;
  }
}

export enum Visibility {
  Public = 0,
  Private = 1,
  Protected = 2,
}

export class FieldInfo {
  namePtr: usize;
  nameLen: i32;
  typeId: i32;
  offset: i32;
  size: i32;
  next: usize;
  nominalTypeId: i32;
  isInline: i32;
  vis: i32;
  ownerStructId: i32;
  isReadonly: i32;
}

export class StructInfo {
  id: i32;
  namePtr: usize;
  nameLen: i32;
  firstField: usize;
  size: i32;
  nodePtr: AstNode?;
  next: usize;
  isManaged: i32;
  gcTypeIdx: i32;
  isMmio: i32;
  hashNext: usize;
  isValue: i32;
  align: i32;
  baseStructId: i32;
  isPacked: i32;
  explicitAlign: i32;
  isAbstract: i32;
  isUnion: i32;
}

export class FunctionInfo {
  namePtr: usize;
  nameLen: i32;
  isExport: i32;
  isDeclare: i32;
  extPtr: usize;
  extLen: i32;
  paramCount: i32;
  retType: i32;
  wasmIdx: i32;
  nodePtr: AstNode?;
  next: usize;
  hashNext: usize;
  paramTypesPtr: usize;
  vis: i32;
  ownerStructId: i32;
  isConsumes: i32;
  isVariadic: i32;
}

export class GlobalInfo {
  namePtr: usize;
  nameLen: i32;
  typeId: i32;
  globalIdx: i32;
  isConst: i32;
  nodePtr: AstNode?;
  next: usize;
  hashNext: usize;
}

export class LocalInfo {
  namePtr: usize;
  nameLen: i32;
  typeId: i32;
  localIdx: i32;
  depth: i32;
  defBlock: i32;
  initialized: i32;
  consumed: i32;
  viewOwnerIdx: i32;
  isConst: i32;
  isMutated: i32;
  isUserLet: i32;
  knownElemCount: i32;
  defLine: i32;
  defCol: i32;
  defFileId: i32;
  next: usize;
}

export class StringLiteralEntry {
  ptr: usize;
  len: i32;
  offset: i32;
  next: usize;
}

export class LabelInfo {
  namePtr: usize;
  nameLen: i32;
  id: i32;
  nodePtr: AstNode?;
  next: usize;
}

export class NewtypeInfo {
  namePtr: usize;
  nameLen: i32;
  typeNode: AstNode?;
  baseType: i32;
  unitPtr: usize;
  unitLen: i32;
  next: usize;
  id: i32;
  hashNext: usize;
  predicate: AstNode?;
  isAlias: i32;
}

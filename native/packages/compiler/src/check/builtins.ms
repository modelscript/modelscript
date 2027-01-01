// SPDX-License-Identifier: AGPL-3.0-or-later
// Builtin intrinsic call type-checking (load/store, atomics, SIMD/GPU, volatile, reflection).
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { AstNode, NodeKind } from "../ir/ast";
import { diagErrorAtFileId } from "../diag";
import {
  TK_AMP,
  TK_ANDAND,
  TK_BANG,
  TK_CARET,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_NEQ,
  TK_OROR,
  TK_PERCENT,
  TK_PIPE,
  TK_PLUS,
  TK_SHL,
  TK_SHR,
  TK_SLASH,
  TK_STAR,
  TK_TILDE,
} from "../parse/tokens";
import {
  arrayElemType,
  FieldInfo,
  fnTypeParamCount,
  FunctionInfo,
  GlobalInfo,
  internArrayType,
  isArrayType,
  isFnType,
  isNewtypeId,
  isNullableType,
  isPtrType,
  isStructId,
  isTypedPtr,
  isUnitType,
  LocalInfo,
  makePtrType,
  NewtypeInfo,
  ptrElemType,
  StringLiteralEntry,
  StructInfo,
  TY_BF16,
  TY_BOOL,
  TY_ERROR,
  TY_F16,
  TY_F32,
  TY_F64,
  TY_I16,
  TY_I32,
  TY_I64,
  TY_I128,
  TY_I8,
  TY_NEVER,
  TY_NULL,
  TY_STR,
  TY_STRUCT_BASE,
  TY_U16,
  TY_U32,
  TY_U64,
  TY_U128,
  TY_U8,
  TY_USIZE,
  TY_V128,
  TY_F32X4,
  TY_F64X2,
  TY_I32X4,
  TY_VOID,
  isSimdVecType,
  unitBaseType,
  unwrapNullable,
  BUILTIN_SIMD_LOAD128,
  BUILTIN_SIMD_STORE128,
  BUILTIN_F32X4_SPLAT,
  BUILTIN_F32X4_ADD,
  BUILTIN_F32X4_SUB,
  BUILTIN_F32X4_MUL,
  BUILTIN_F32X4_DIV,
  BUILTIN_F32X4_MIN,
  BUILTIN_F32X4_MAX,
  BUILTIN_F32X4_EXTRACT,
  BUILTIN_F64X2_SPLAT,
  BUILTIN_F64X2_ADD,
  BUILTIN_F64X2_SUB,
  BUILTIN_F64X2_MUL,
  BUILTIN_F64X2_DIV,
  BUILTIN_F64X2_EXTRACT,
  BUILTIN_I32X4_SPLAT,
  BUILTIN_I32X4_ADD,
  BUILTIN_I32X4_SUB,
  BUILTIN_I32X4_MUL,
  BUILTIN_I32X4_AND,
  BUILTIN_I32X4_OR,
  BUILTIN_I32X4_XOR,
  BUILTIN_I32X4_EXTRACT,
  BUILTIN_V128_AND,
  BUILTIN_V128_OR,
  BUILTIN_V128_XOR,
  BUILTIN_V128_NOT,
  BUILTIN_F64_SQRT,
  BUILTIN_F64_FLOOR,
  BUILTIN_F64_CEIL,
  BUILTIN_F64_NEAREST,
  BUILTIN_F64_TRUNC,
  BUILTIN_F64_ABS,
  BUILTIN_F64_MIN,
  BUILTIN_F64_MAX,
  BUILTIN_F64_COPYSIGN,
  BUILTIN_F32_SQRT,
  BUILTIN_F32_FLOOR,
  BUILTIN_F32_CEIL,
  BUILTIN_F32_NEAREST,
  BUILTIN_F32_TRUNC,
  BUILTIN_F32_ABS,
  BUILTIN_F32_MIN,
  BUILTIN_F32_MAX,
  BUILTIN_F32_COPYSIGN,
  BUILTIN_F32X4_SQRT,
  BUILTIN_F32X4_ABS,
  BUILTIN_F32X4_NEG,
  BUILTIN_F64X2_SQRT,
  BUILTIN_F64X2_ABS,
  BUILTIN_F64X2_NEG,
  BUILTIN_F64X2_MIN,
  BUILTIN_F64X2_MAX,
  BUILTIN_F64X2_FLOOR,
  BUILTIN_F64X2_CEIL,
  BUILTIN_F64X2_TRUNC,
  BUILTIN_F64X2_NEAREST,
  BUILTIN_F32X4_FLOOR,
  BUILTIN_F32X4_CEIL,
  BUILTIN_F32X4_TRUNC,
  BUILTIN_F32X4_NEAREST,
  BUILTIN_I32X4_MIN_S,
  BUILTIN_I32X4_MAX_S,
  BUILTIN_I32X4_ABS,
  BUILTIN_I32X4_NEG,
  BUILTIN_ATOMIC_ADD,
  BUILTIN_ATOMIC_AND,
  BUILTIN_ATOMIC_CAS,
  BUILTIN_ATOMIC_CAS_WEAK,
  BUILTIN_ATOMIC_LOAD,
  BUILTIN_ATOMIC_MAX,
  BUILTIN_ATOMIC_MIN,
  BUILTIN_ATOMIC_NOTIFY,
  BUILTIN_ATOMIC_OR,
  BUILTIN_ATOMIC_STORE,
  BUILTIN_ATOMIC_SUB,
  BUILTIN_ATOMIC_WAIT,
  BUILTIN_ATOMIC_WAIT64,
  BUILTIN_ATOMIC_XCHG,
  BUILTIN_ATOMIC_XOR,
  BUILTIN_CALL_INDIRECT1,
  BUILTIN_CALL_INDIRECT_RANGE,
  BUILTIN_CALL_PTR,
  BUILTIN_CHANGETYPE,
  BUILTIN_CLI,
  BUILTIN_EMBED_BYTES,
  BUILTIN_FENCE,
  BUILTIN_HLT,
  BUILTIN_INB,
  BUILTIN_INL,
  BUILTIN_INT_TRIGGER,
  BUILTIN_INVLPG,
  BUILTIN_INW,
  BUILTIN_IO_BARRIER,
  BUILTIN_LGDT,
  BUILTIN_LIDT,
  BUILTIN_LOAD,
  BUILTIN_LOCAL_ID_X,
  BUILTIN_LOCAL_ID_Y,
  BUILTIN_LOCAL_ID_Z,
  BUILTIN_LTR,
  BUILTIN_MS_PROP_COUNT,
  BUILTIN_MS_PROP_PTR,
  BUILTIN_MS_SYM_COUNT,
  BUILTIN_MS_SYM_PTR,
  BUILTIN_NUM_WORKGROUPS_X,
  BUILTIN_NUM_WORKGROUPS_Y,
  BUILTIN_NUM_WORKGROUPS_Z,
  BUILTIN_OUTB,
  BUILTIN_OUTL,
  BUILTIN_OUTW,
  BUILTIN_RDMSR,
  BUILTIN_RDTSC,
  BUILTIN_READ_CR2,
  BUILTIN_READ_CR3,
  BUILTIN_SET_BASEPRI,
  BUILTIN_SETJMP,
  BUILTIN_LONGJMP,
  BUILTIN_VA_START,
  BUILTIN_VA_END,
  BUILTIN_STACK_ALLOC,
  BUILTIN_STI,
  BUILTIN_STORE,
  BUILTIN_SUBGROUP_BALLOT,
  BUILTIN_SUBGROUP_ID,
  BUILTIN_SUBGROUP_INVOCATION_ID,
  BUILTIN_SUBGROUP_REDUCE_ADD_F32,
  BUILTIN_CT_DECLASSIFY_I32,
  BUILTIN_MEM_ZEROIZE,
  BUILTIN_SELECT_CT_I32,
  BUILTIN_SUBGROUP_SHUFFLE_F32,
  BUILTIN_SUBGROUP_SIZE,
  BUILTIN_SYMBOLIC,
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
  BUILTIN_VOLATILE_LOAD,
  BUILTIN_VOLATILE_STORE,
  BUILTIN_WORKGROUP_BARRIER,
  BUILTIN_WORKGROUP_ID_X,
  BUILTIN_WORKGROUP_ID_Y,
  BUILTIN_WORKGROUP_ID_Z,
  BUILTIN_WORKGROUP_LOAD_F32,
  BUILTIN_WORKGROUP_STORE_F32,
  BUILTIN_WRITE_CR3,
  BUILTIN_WRMSR,
} from "../ir/types";
import {
  CheckContext,
  typeByteSize,
} from "../ir/symbols";
import { CheckError, checkError, checkErrorCode } from "./diag";

function isCompatibleSimdVec(expected: i32, actual: i32): bool {
  if (actual == TY_ERROR) return true;
  if (expected == TY_V128) return isSimdVecType(actual);
  return actual == expected || actual == TY_V128;
}

function isSimdFloatLit(n: AstNode): bool {
  if (n.kind == NodeKind.Float) return true;
  return n.kind == NodeKind.Unary && n.op == TK_MINUS && n.left != null && n.left.kind == NodeKind.Float;
}

function isSimdIntCompat(ty: i32): bool {
  return (
    ty == TY_I32 ||
    ty == TY_U32 ||
    ty == TY_I8 ||
    ty == TY_U8 ||
    ty == TY_I16 ||
    ty == TY_U16 ||
    ty == TY_USIZE
  );
}

function isValidAtomicElemType(ty: i32): bool {
  return (
    ty == TY_I8 ||
    ty == TY_U8 ||
    ty == TY_I16 ||
    ty == TY_U16 ||
    ty == TY_I32 ||
    ty == TY_U32 ||
    ty == TY_I64 ||
    ty == TY_U64 ||
    ty == TY_USIZE
  );
}

function countBuiltinArgs(fc: AstNode?): i32 {
  let n = 0;
  let cur = fc;
  while (cur != null) {
    n += 1;
    cur = cur.next;
  }
  return n;
}

function declHasMarkerInterface(
  prog: AstNode,
  structNamePtr: usize,
  structNameLen: i32,
  markerPtr: usize,
  markerLen: i32
): bool {
  if (structNameLen <= 0) return false;
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Struct || cur.kind == NodeKind.Class) {
      if (
        cur.nameLen == structNameLen &&
        bytesSliceEqual(cur.namePtr, cur.nameLen, structNamePtr, structNameLen)
      ) {
        let iface = cur.typeNode;
        while (iface != null) {
          if (
            iface.kind == NodeKind.TypeNamed &&
            iface.nameLen == markerLen &&
            bytesSliceEqual(iface.namePtr, iface.nameLen, markerPtr, markerLen)
          ) {
            return true;
          }
          iface = iface.next;
        }
      }
    } else if (cur.kind == NodeKind.Impl) {
      if (
        cur.nameLen == markerLen &&
        bytesSliceEqual(cur.namePtr, cur.nameLen, markerPtr, markerLen) &&
        cur.typeNode != null &&
        cur.typeNode.kind == NodeKind.TypeNamed &&
        cur.typeNode.nameLen == structNameLen &&
        bytesSliceEqual(cur.typeNode.namePtr, cur.typeNode.nameLen, structNamePtr, structNameLen)
      ) {
        return true;
      }
    }
    cur = cur.next;
  }
  return false;
}

function writeSendTypeName(b: ByteBuffer, ctx: CheckContext, ty: i32): void {
  if (isNullableType(ty)) {
    writeSendTypeName(b, ctx, unwrapNullable(ty));
    b.writeByte(63); // '?'
    return;
  }
  if (isTypedPtr(ty)) {
    writeSendTypeName(b, ctx, ptrElemType(ty));
    b.writeByte(42); // '*'
    return;
  }
  if (isFnType(ty)) {
    b.writeString("function" as u8*);
    return;
  }
  if (isArrayType(ty)) {
    writeSendTypeName(b, ctx, arrayElemType(ty));
    b.writeString("[]" as u8*);
    return;
  }
  if (isStructId(ty)) {
    let stPtr = ctx.findStructById(ty - TY_STRUCT_BASE);
    if (stPtr != 0) {
      unsafe { let st = stPtr as StructInfo;
      if (st.nameLen > 0) {
        b.writeBytes(st.namePtr as u8*, st.nameLen);
        return;
      } }
    }
    b.writeString("struct" as u8*);
    return;
  }
  switch (ty) {
    case TY_I8: { b.writeString("i8" as u8*); return; }
    case TY_U8: { b.writeString("u8" as u8*); return; }
    case TY_I16: { b.writeString("i16" as u8*); return; }
    case TY_U16: { b.writeString("u16" as u8*); return; }
    case TY_I32: { b.writeString("i32" as u8*); return; }
    case TY_U32: { b.writeString("u32" as u8*); return; }
    case TY_I64: { b.writeString("i64" as u8*); return; }
    case TY_U64: { b.writeString("u64" as u8*); return; }
    case TY_I128: { b.writeString("i128" as u8*); return; }
    case TY_U128: { b.writeString("u128" as u8*); return; }
    case TY_F16: { b.writeString("f16" as u8*); return; }
    case TY_BF16: { b.writeString("bf16" as u8*); return; }
    case TY_F32: { b.writeString("f32" as u8*); return; }
    case TY_F64: { b.writeString("f64" as u8*); return; }
    case TY_BOOL: { b.writeString("bool" as u8*); return; }
    case TY_USIZE: { b.writeString("usize" as u8*); return; }
    case TY_STR: { b.writeString("str" as u8*); return; }
    default: { b.writeString("<type>" as u8*); return; }
  }
}

function isSendScalarType(ty: i32): bool {
  switch (ty) {
    case TY_ERROR: { return true; }
    case TY_VOID: { return true; }
    case TY_NEVER: { return true; }
    case TY_NULL: { return true; }
    case TY_I8: { return true; }
    case TY_U8: { return true; }
    case TY_I16: { return true; }
    case TY_U16: { return true; }
    case TY_I32: { return true; }
    case TY_U32: { return true; }
    case TY_I64: { return true; }
    case TY_U64: { return true; }
    case TY_I128: { return true; }
    case TY_U128: { return true; }
    case TY_F16: { return true; }
    case TY_BF16: { return true; }
    case TY_F32: { return true; }
    case TY_F64: { return true; }
    case TY_BOOL: { return true; }
    case TY_USIZE: { return true; }
    case TY_STR: { return true; }
    case TY_V128: { return true; }
    case TY_F32X4: { return true; }
    case TY_F64X2: { return true; }
    case TY_I32X4: { return true; }
    default: { return false; }
  }
}

function emitNonSendSpawnError(ctx: CheckContext, node: AstNode, ty: i32): void {
  let b = new ByteBuffer(128);
  b.writeString("threadSpawn context argument of type '" as u8*);
  writeSendTypeName(b, ctx, ty);
  b.writeString("' is not 'Send' under '--shared-memory' (implement 'Send' or 'Sync')" as u8*);
  b.writeByte(0);
  diagErrorAtFileId(
    node.fileId,
    node.line,
    node.col,
    String.new(b.data as usize, (b.len - 1) as isize)
  );
}

export extend CheckContext {
  checkAtomicTypes(node: AstNode, ty: i32, fc: AstNode?, valArgCount: i32): i32 {
    let physTy = this.unwrapPhysicalType(ty);
    if (physTy != TY_ERROR && !isValidAtomicElemType(physTy)) {
      checkErrorCode(node, CheckError.TypeMismatch, TY_I32, physTy);
      return TY_ERROR;
    }
    if (fc != null && fc.resolvedType != TY_ERROR && !isPtrType(fc.resolvedType) && fc.resolvedType != TY_I32 && fc.resolvedType != TY_U32) {
      checkErrorCode(fc, CheckError.TypeMismatch, TY_USIZE, fc.resolvedType);
      return TY_ERROR;
    }
    if (valArgCount > 0 && fc != null) {
      let valArg1 = fc.next;
      if (node.extra == null && fc.resolvedType == TY_USIZE) {
        if (valArg1 != null && valArg1.resolvedType != TY_ERROR) {
          let vPhys = this.unwrapPhysicalType(valArg1.resolvedType);
          if (!isValidAtomicElemType(vPhys)) {
            checkErrorCode(valArg1, CheckError.TypeMismatch, TY_I32, vPhys);
            return TY_ERROR;
          }
        }
      }
      if (physTy == TY_I64 || physTy == TY_U64) {
        if (valArg1 != null && valArg1.kind == NodeKind.Int) {
          valArg1.resolvedType = physTy;
        }
        if (valArgCount >= 2 && valArg1 != null) {
          let valArg2 = valArg1.next;
          if (valArg2 != null && valArg2.kind == NodeKind.Int) {
            valArg2.resolvedType = physTy;
          }
        }
      }
    }
    return physTy;
  }

  checkBuiltinCall(node: AstNode, cp: usize, cl: i32): i32 {
    if (cl < 3) return -1;
    // O(1) first-byte pre-filter: all builtins start with one of `_acefhilmorstvw`.
    unsafe { switch ((cp as u8*)[0] as i32) {
      case '_': case 'a': case 'c': case 'e': case 'f': case 'h': case 'i':
      case 'l': case 'm': case 'o': case 'r': case 's': case 't': case 'v': case 'w':
        break;
      default:
        return -1;
    } }
    // __qty(val, unit)
    if (bytesSliceEqual(cp, cl, "__qty" as usize, 5)) {
      node.resolvedIdx = BUILTIN_SYMBOLIC;
      node.resolvedType = TY_F64;
      return TY_F64;
    }
    // load
    if (bytesSliceEqual(cp, cl, "load" as usize, 4)) {
      let ty = this.resolveTypeNode(node.extra);
      node.resolvedIdx = BUILTIN_LOAD; // builtin load
      node.resolvedType = this.unwrapPhysicalType(ty);
      return ty;
    }
    // store
    if (bytesSliceEqual(cp, cl, "store" as usize, 5)) {
      let ex = node.extra;
      let ty = this.resolveTypeNode(ex);
      node.resolvedIdx = BUILTIN_STORE; // builtin store
      node.resolvedType = TY_VOID;
      if (ex != null) ex.resolvedType = this.unwrapPhysicalType(ty);
      return TY_VOID;
    }
    // changetype
    if (bytesSliceEqual(cp, cl, "changetype" as usize, 10)) {
      let ty = this.resolveTypeNode(node.extra);
      node.resolvedIdx = BUILTIN_CHANGETYPE; // builtin changetype
      node.resolvedType = this.unwrapPhysicalType(ty);
      return ty;
    }
    // atomicLoad<T>(ptr, order) -> -20
    if (bytesSliceEqual(cp, cl, "atomicLoad" as usize, 10)) {
      let ex = node.extra;
      let fc = node.firstChild;
      let nArgs = countBuiltinArgs(fc);
      if (nArgs < 1 || nArgs > 2) {
        checkErrorCode(node, CheckError.ArityMismatch, 0, 0);
        node.resolvedIdx = BUILTIN_ATOMIC_LOAD;
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      let ty = this.resolveTypeNode(ex) if ex != null else TY_I32;
      if (ex == null && fc != null) {
        let pTy = fc.resolvedType;
        if (isPtrType(pTy)) ty = ptrElemType(pTy);
      }
      let physTy = this.checkAtomicTypes(node, ty, fc, 0);
      if (physTy == TY_ERROR) {
        node.resolvedIdx = BUILTIN_ATOMIC_LOAD;
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      if (ex != null) ex.resolvedType = physTy;
      node.resolvedIdx = BUILTIN_ATOMIC_LOAD;
      node.resolvedType = physTy;
      return ty;
    }
    // atomicStore<T>(ptr, val, order) -> -21
    if (bytesSliceEqual(cp, cl, "atomicStore" as usize, 11)) {
      let ex = node.extra;
      let fc = node.firstChild;
      let nArgs = countBuiltinArgs(fc);
      if (nArgs < 2 || nArgs > 3) {
        checkErrorCode(node, CheckError.ArityMismatch, 0, 0);
        node.resolvedIdx = BUILTIN_ATOMIC_STORE;
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      let ty = this.resolveTypeNode(ex) if ex != null else TY_I32;
      if (ex == null && fc != null) {
        let pTy = fc.resolvedType;
        if (isPtrType(pTy)) ty = ptrElemType(pTy);
      }
      let physTy = this.checkAtomicTypes(node, ty, fc, 1);
      if (ex != null && physTy != TY_ERROR) ex.resolvedType = physTy;
      node.resolvedIdx = BUILTIN_ATOMIC_STORE;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // atomicCas<T> / atomicCAS<T>(ptr, expected, desired, succOrder?, failOrder?) -> -22
    // atomicCasWeak<T> / atomicCASWeak<T>(ptr, expected, desired, succOrder?, failOrder?) -> -94
    if (
      bytesSliceEqual(cp, cl, "atomicCas" as usize, 9) ||
      bytesSliceEqual(cp, cl, "atomicCAS" as usize, 9) ||
      bytesSliceEqual(cp, cl, "atomicCasWeak" as usize, 13) ||
      bytesSliceEqual(cp, cl, "atomicCASWeak" as usize, 13)
    ) {
      let isWeak = cl == 13;
      let casIdx = BUILTIN_ATOMIC_CAS_WEAK if isWeak else BUILTIN_ATOMIC_CAS;
      let ex = node.extra;
      let fc = node.firstChild;
      let nArgs = countBuiltinArgs(fc);
      if (nArgs < 3 || nArgs > 5) {
        checkErrorCode(node, CheckError.ArityMismatch, 0, 0);
        node.resolvedIdx = casIdx;
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      let ty = this.resolveTypeNode(ex) if ex != null else TY_I32;
      if (ex == null && fc != null) {
        let pTy = fc.resolvedType;
        if (isPtrType(pTy)) ty = ptrElemType(pTy);
      }
      let physTy = this.checkAtomicTypes(node, ty, fc, 2);
      if (physTy == TY_ERROR) {
        node.resolvedIdx = casIdx;
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      if (ex != null) ex.resolvedType = physTy;
      node.resolvedIdx = casIdx;
      node.resolvedType = physTy;
      return ty;
    }
    // atomicAdd<T>(ptr, delta, order) -> -23
    if (bytesSliceEqual(cp, cl, "atomicAdd" as usize, 9)) {
      let ex = node.extra;
      let fc = node.firstChild;
      let nArgs = countBuiltinArgs(fc);
      if (nArgs < 2 || nArgs > 3) {
        checkErrorCode(node, CheckError.ArityMismatch, 0, 0);
        node.resolvedIdx = BUILTIN_ATOMIC_ADD;
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      let ty = this.resolveTypeNode(ex) if ex != null else TY_I32;
      if (ex == null && fc != null) {
        let pTy = fc.resolvedType;
        if (isPtrType(pTy)) ty = ptrElemType(pTy);
      }
      let physTy = this.checkAtomicTypes(node, ty, fc, 1);
      if (physTy == TY_ERROR) {
        node.resolvedIdx = BUILTIN_ATOMIC_ADD;
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      if (ex != null) ex.resolvedType = physTy;
      node.resolvedIdx = BUILTIN_ATOMIC_ADD;
      node.resolvedType = physTy;
      return ty;
    }
    // fence(order) -> -24
    if (bytesSliceEqual(cp, cl, "fence" as usize, 5)) {
      let nArgs = countBuiltinArgs(node.firstChild);
      if (nArgs > 1) {
        checkErrorCode(node, CheckError.ArityMismatch, 0, 0);
        node.resolvedIdx = BUILTIN_FENCE;
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      node.resolvedIdx = BUILTIN_FENCE;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // atomicWait32(ptr, expected, timeoutNs) -> -25
    if (bytesSliceEqual(cp, cl, "atomicWait32" as usize, 12)) {
      let fc = node.firstChild;
      let nArgs = countBuiltinArgs(fc);
      if (nArgs < 2 || nArgs > 3) {
        checkErrorCode(node, CheckError.ArityMismatch, 0, 0);
        node.resolvedIdx = BUILTIN_ATOMIC_WAIT;
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      if (fc != null && isTypedPtr(fc.resolvedType)) {
        let ePhys = this.unwrapPhysicalType(ptrElemType(fc.resolvedType));
        if (ePhys != TY_ERROR && ePhys != TY_I32 && ePhys != TY_U32 && ePhys != TY_USIZE) {
          checkErrorCode(fc, CheckError.TypeMismatch, TY_I32, ePhys);
        }
      }
      node.resolvedIdx = BUILTIN_ATOMIC_WAIT;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    // atomicNotify(ptr, count) -> -26
    if (bytesSliceEqual(cp, cl, "atomicNotify" as usize, 12)) {
      let fc = node.firstChild;
      let nArgs = countBuiltinArgs(fc);
      if (nArgs < 1 || nArgs > 2) {
        checkErrorCode(node, CheckError.ArityMismatch, 0, 0);
        node.resolvedIdx = BUILTIN_ATOMIC_NOTIFY;
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      if (fc != null && isTypedPtr(fc.resolvedType)) {
        let ePhys = this.unwrapPhysicalType(ptrElemType(fc.resolvedType));
        if (ePhys != TY_ERROR && ePhys != TY_I32 && ePhys != TY_U32 && ePhys != TY_USIZE) {
          checkErrorCode(fc, CheckError.TypeMismatch, TY_I32, ePhys);
        }
      }
      node.resolvedIdx = BUILTIN_ATOMIC_NOTIFY;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    // threadYield() -> -27
    if (bytesSliceEqual(cp, cl, "threadYield" as usize, 11)) {
      node.resolvedIdx = BUILTIN_THREAD_YIELD;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // atomicExchange / atomicAnd / atomicOr / atomicXor / atomicSub / atomicMin / atomicMax -> -45..-51
    let rmwIdx = 0;
    if (bytesSliceEqual(cp, cl, "atomicExchange" as usize, 14)) {
      rmwIdx = BUILTIN_ATOMIC_XCHG;
    } else if (bytesSliceEqual(cp, cl, "atomicAnd" as usize, 9)) {
      rmwIdx = BUILTIN_ATOMIC_AND;
    } else if (bytesSliceEqual(cp, cl, "atomicOr" as usize, 8)) {
      rmwIdx = BUILTIN_ATOMIC_OR;
    } else if (bytesSliceEqual(cp, cl, "atomicXor" as usize, 9)) {
      rmwIdx = BUILTIN_ATOMIC_XOR;
    } else if (bytesSliceEqual(cp, cl, "atomicSub" as usize, 9)) {
      rmwIdx = BUILTIN_ATOMIC_SUB;
    } else if (bytesSliceEqual(cp, cl, "atomicMin" as usize, 9)) {
      rmwIdx = BUILTIN_ATOMIC_MIN;
    } else if (bytesSliceEqual(cp, cl, "atomicMax" as usize, 9)) {
      rmwIdx = BUILTIN_ATOMIC_MAX;
    }
    if (rmwIdx != 0) {
      let ex = node.extra;
      let fc = node.firstChild;
      let nArgs = countBuiltinArgs(fc);
      if (nArgs < 2 || nArgs > 3) {
        checkErrorCode(node, CheckError.ArityMismatch, 0, 0);
        node.resolvedIdx = rmwIdx;
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      let ty = this.resolveTypeNode(ex) if ex != null else TY_I32;
      if (ex == null && fc != null) {
        let pTy = fc.resolvedType;
        if (isPtrType(pTy)) ty = ptrElemType(pTy);
      }
      let physTy = this.checkAtomicTypes(node, ty, fc, 1);
      if (physTy == TY_ERROR) {
        node.resolvedIdx = rmwIdx;
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      if (ex != null) ex.resolvedType = physTy;
      node.resolvedIdx = rmwIdx;
      node.resolvedType = physTy;
      return ty;
    }
    // atomicWait64(ptr, expected, timeoutNs) -> -52
    if (bytesSliceEqual(cp, cl, "atomicWait64" as usize, 12)) {
      let fc = node.firstChild;
      let nArgs = countBuiltinArgs(fc);
      if (nArgs < 2 || nArgs > 3) {
        checkErrorCode(node, CheckError.ArityMismatch, 0, 0);
        node.resolvedIdx = BUILTIN_ATOMIC_WAIT64;
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      if (fc != null && isTypedPtr(fc.resolvedType)) {
        let ePhys = this.unwrapPhysicalType(ptrElemType(fc.resolvedType));
        if (ePhys != TY_ERROR && ePhys != TY_I64 && ePhys != TY_U64) {
          checkErrorCode(fc, CheckError.TypeMismatch, TY_I64, ePhys);
        }
      }
      if (fc != null) {
        let expArg = fc.next;
        if (expArg != null && expArg.kind == NodeKind.Int) {
          expArg.resolvedType = TY_I64;
        }
      }
      node.resolvedIdx = BUILTIN_ATOMIC_WAIT64;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    // subgroup_ballot(pred) -> BUILTIN_SUBGROUP_BALLOT (-53)
    if (bytesSliceEqual(cp, cl, "subgroup_ballot" as usize, 15)) {
      node.resolvedIdx = BUILTIN_SUBGROUP_BALLOT;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    // threadId() -> BUILTIN_THREAD_ID (-54)
    if (bytesSliceEqual(cp, cl, "threadId" as usize, 8)) {
      node.resolvedIdx = BUILTIN_THREAD_ID;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    // threadJoin(tid) -> BUILTIN_THREAD_JOIN (-190)
    if (bytesSliceEqual(cp, cl, "threadJoin" as usize, 10)) {
      let fc = node.firstChild;
      let nArgs = countBuiltinArgs(fc);
      if (nArgs != 1) {
        checkErrorCode(node, CheckError.ArityMismatch, 1, nArgs);
        node.resolvedIdx = BUILTIN_THREAD_JOIN;
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      if (fc != null) {
        let aTy = this.unwrapPhysicalType(fc.resolvedType);
        if (aTy != TY_ERROR && !isSimdIntCompat(aTy)) {
          checkErrorCode(fc, CheckError.TypeMismatch, TY_I32, aTy);
        }
      }
      node.resolvedIdx = BUILTIN_THREAD_JOIN;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    // callIndirect1(fnPtr, arg0) -> BUILTIN_CALL_INDIRECT1 (-55)
    if (bytesSliceEqual(cp, cl, "callIndirect1" as usize, 13)) {
      if (node.typeNode != null) {
        let fnTy = this.resolveTypeNode(node.typeNode);
        if (isFnType(fnTy) && node.intVal != fnTypeParamCount(fnTy)) {
          checkErrorCode(node, CheckError.ArityMismatch, fnTypeParamCount(fnTy), node.intVal);
        }
      }
      node.resolvedIdx = BUILTIN_CALL_INDIRECT1;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    // callIndirectRange(fnPtr, lo, hi, this) -> BUILTIN_CALL_INDIRECT_RANGE (-56)
    unsafe { if (cl == 17 && bytesSliceEqual(cp, 6, "callIn" as usize, 6) && bytesSliceEqual(cp + 6, 10, "directRang" as usize, 10) && (cp as u8*)[16] == 'e') {
      node.resolvedIdx = BUILTIN_CALL_INDIRECT_RANGE;
      node.resolvedType = TY_I32;
      return TY_I32;
    } }
    // workgroupLoadF32(idx) -> BUILTIN_WORKGROUP_LOAD_F32 (-39)
    if (bytesSliceEqual(cp, cl, "workgroupLoadF32" as usize, 16)) {
      node.resolvedIdx = BUILTIN_WORKGROUP_LOAD_F32;
      node.resolvedType = TY_F32;
      return TY_F32;
    }
    // workgroupStoreF32(idx, val) -> BUILTIN_WORKGROUP_STORE_F32 (-40)
    if (bytesSliceEqual(cp, cl, "workgroupStoreF32" as usize, 17)) {
      node.resolvedIdx = BUILTIN_WORKGROUP_STORE_F32;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // thread_id_x / y / z -> BUILTIN_THREAD_ID_X / Y / Z
    if (cl == 11 && bytesSliceEqual(cp, 10, "thread_id_" as usize, 10)) {
      unsafe { let axis = (cp as u8*)[10] as i32;
      switch (axis) {
        case 'x': { node.resolvedIdx = BUILTIN_THREAD_ID_X; node.resolvedType = TY_I32; return TY_I32; }
        case 'y': { node.resolvedIdx = BUILTIN_THREAD_ID_Y; node.resolvedType = TY_I32; return TY_I32; }
        case 'z': { node.resolvedIdx = BUILTIN_THREAD_ID_Z; node.resolvedType = TY_I32; return TY_I32; }
        default: break;
      } }
    }
    // workgroup_id_x / y / z -> BUILTIN_WORKGROUP_ID_X / Y / Z
    if (cl == 14 && bytesSliceEqual(cp, 13, "workgroup_id_" as usize, 13)) {
      unsafe { let axis = (cp as u8*)[13] as i32;
      switch (axis) {
        case 'x': { node.resolvedIdx = BUILTIN_WORKGROUP_ID_X; node.resolvedType = TY_I32; return TY_I32; }
        case 'y': { node.resolvedIdx = BUILTIN_WORKGROUP_ID_Y; node.resolvedType = TY_I32; return TY_I32; }
        case 'z': { node.resolvedIdx = BUILTIN_WORKGROUP_ID_Z; node.resolvedType = TY_I32; return TY_I32; }
        default: break;
      } }
    }
    // local_id_x / y / z -> BUILTIN_LOCAL_ID_X / Y / Z
    if (cl == 10 && bytesSliceEqual(cp, 9, "local_id_" as usize, 9)) {
      unsafe { let axis = (cp as u8*)[9] as i32;
      switch (axis) {
        case 'x': { node.resolvedIdx = BUILTIN_LOCAL_ID_X; node.resolvedType = TY_I32; return TY_I32; }
        case 'y': { node.resolvedIdx = BUILTIN_LOCAL_ID_Y; node.resolvedType = TY_I32; return TY_I32; }
        case 'z': { node.resolvedIdx = BUILTIN_LOCAL_ID_Z; node.resolvedType = TY_I32; return TY_I32; }
        default: break;
      } }
    }
    // num_workgroups_x / y / z -> BUILTIN_NUM_WORKGROUPS_X / Y / Z
    if (cl == 16 && bytesSliceEqual(cp, 15, "num_workgroups_" as usize, 15)) {
      unsafe { let axis = (cp as u8*)[15] as i32;
      switch (axis) {
        case 'x': { node.resolvedIdx = BUILTIN_NUM_WORKGROUPS_X; node.resolvedType = TY_I32; return TY_I32; }
        case 'y': { node.resolvedIdx = BUILTIN_NUM_WORKGROUPS_Y; node.resolvedType = TY_I32; return TY_I32; }
        case 'z': { node.resolvedIdx = BUILTIN_NUM_WORKGROUPS_Z; node.resolvedType = TY_I32; return TY_I32; }
        default: break;
      } }
    }
    // subgroup_size -> BUILTIN_SUBGROUP_SIZE (-217)
    if (bytesSliceEqual(cp, cl, "subgroup_size" as usize, 13)) {
      node.resolvedIdx = BUILTIN_SUBGROUP_SIZE;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    // subgroup_invocation_id -> BUILTIN_SUBGROUP_INVOCATION_ID (-218)
    if (bytesSliceEqual(cp, cl, "subgroup_invocation_id" as usize, 22)) {
      node.resolvedIdx = BUILTIN_SUBGROUP_INVOCATION_ID;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    // subgroup_id -> BUILTIN_SUBGROUP_ID (-35)
    if (bytesSliceEqual(cp, cl, "subgroup_id" as usize, 11)) {
      node.resolvedIdx = BUILTIN_SUBGROUP_ID;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    // workgroup_barrier -> BUILTIN_WORKGROUP_BARRIER (-36)
    if (bytesSliceEqual(cp, cl, "workgroup_barrier" as usize, 17)) {
      node.resolvedIdx = BUILTIN_WORKGROUP_BARRIER;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // subgroup_reduce_add_f32 -> BUILTIN_SUBGROUP_REDUCE_ADD_F32 (-37)
    if (bytesSliceEqual(cp, cl, "subgroup_reduce_add_f32" as usize, 23)) {
      node.resolvedIdx = BUILTIN_SUBGROUP_REDUCE_ADD_F32;
      node.resolvedType = TY_F32;
      return TY_F32;
    }
    // subgroup_shuffle_f32 -> BUILTIN_SUBGROUP_SHUFFLE_F32 (-38)
    if (bytesSliceEqual(cp, cl, "subgroup_shuffle_f32" as usize, 20)) {
      node.resolvedIdx = BUILTIN_SUBGROUP_SHUFFLE_F32;
      node.resolvedType = TY_F32;
      return TY_F32;
    }
    // select_ct_i32(cond, a, b) -> BUILTIN_SELECT_CT_I32 (-191)
    if (bytesSliceEqual(cp, cl, "select_ct_i32" as usize, 13)) {
      node.resolvedIdx = BUILTIN_SELECT_CT_I32;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    // mem_zeroize(ptr, len) -> BUILTIN_MEM_ZEROIZE (-192)
    if (bytesSliceEqual(cp, cl, "mem_zeroize" as usize, 11)) {
      node.resolvedIdx = BUILTIN_MEM_ZEROIZE;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // ct_declassify_i32(x) -> BUILTIN_CT_DECLASSIFY_I32 (-193)
    if (bytesSliceEqual(cp, cl, "ct_declassify_i32" as usize, 17)) {
      node.resolvedIdx = BUILTIN_CT_DECLASSIFY_I32;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    // __ms_sym_ptr() -> -41, __ms_sym_count() -> -42, __ms_prop_ptr() -> -43, __ms_prop_count() -> -44
    if (bytesSliceEqual(cp, cl, "__ms_sym_ptr" as usize, 12)) {
      node.resolvedIdx = BUILTIN_MS_SYM_PTR;
      node.resolvedType = TY_USIZE;
      return TY_USIZE;
    }
    if (bytesSliceEqual(cp, cl, "__ms_sym_count" as usize, 14)) {
      node.resolvedIdx = BUILTIN_MS_SYM_COUNT;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    if (bytesSliceEqual(cp, cl, "__ms_prop_ptr" as usize, 13)) {
      node.resolvedIdx = BUILTIN_MS_PROP_PTR;
      node.resolvedType = TY_USIZE;
      return TY_USIZE;
    }
    if (bytesSliceEqual(cp, cl, "__ms_prop_count" as usize, 15)) {
      node.resolvedIdx = BUILTIN_MS_PROP_COUNT;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    // volatileLoad<T>(addr) -> -60
    if (bytesSliceEqual(cp, cl, "volatileLoad" as usize, 12)) {
      let ex = node.extra;
      let fc = node.firstChild;
      let ty = this.resolveTypeNode(ex) if ex != null else TY_I32;
      if (ex == null && fc != null) {
        let pTy = fc.resolvedType;
        if (isPtrType(pTy)) ty = ptrElemType(pTy);
      }
      let physTy = this.unwrapPhysicalType(ty);
      if (ex != null) ex.resolvedType = physTy;
      node.resolvedIdx = BUILTIN_VOLATILE_LOAD;
      node.resolvedType = physTy;
      return ty;
    }
    // volatileStore<T>(addr, val) -> -61
    if (bytesSliceEqual(cp, cl, "volatileStore" as usize, 13)) {
      let ex = node.extra;
      let fc = node.firstChild;
      let ty = this.resolveTypeNode(ex) if ex != null else TY_I32;
      if (ex == null && fc != null) {
        let pTy = fc.resolvedType;
        if (isPtrType(pTy)) ty = ptrElemType(pTy);
      }
      if (ex != null) ex.resolvedType = this.unwrapPhysicalType(ty);
      node.resolvedIdx = BUILTIN_VOLATILE_STORE;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // ioBarrier() -> -62
    if (bytesSliceEqual(cp, cl, "ioBarrier" as usize, 9)) {
      node.resolvedIdx = BUILTIN_IO_BARRIER;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // inb(port) -> BUILTIN_INB (-63)
    if (bytesSliceEqual(cp, cl, "inb" as usize, 3)) {
      node.resolvedIdx = BUILTIN_INB;
      node.resolvedType = TY_U8;
      return TY_U8;
    }
    // outb(port, val) -> BUILTIN_OUTB (-64)
    if (bytesSliceEqual(cp, cl, "outb" as usize, 4)) {
      node.resolvedIdx = BUILTIN_OUTB;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // cli() -> BUILTIN_CLI (-65)
    if (bytesSliceEqual(cp, cl, "cli" as usize, 3)) {
      node.resolvedIdx = BUILTIN_CLI;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // sti() -> BUILTIN_STI (-66)
    if (bytesSliceEqual(cp, cl, "sti" as usize, 3)) {
      node.resolvedIdx = BUILTIN_STI;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // hlt() -> BUILTIN_HLT (-67)
    if (bytesSliceEqual(cp, cl, "hlt" as usize, 3)) {
      node.resolvedIdx = BUILTIN_HLT;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // readCr3() -> BUILTIN_READ_CR3 (-68)
    if (bytesSliceEqual(cp, cl, "readCr3" as usize, 7)) {
      node.resolvedIdx = BUILTIN_READ_CR3;
      node.resolvedType = TY_I64;
      return TY_I64;
    }
    // writeCr3(val) -> BUILTIN_WRITE_CR3 (-69)
    if (bytesSliceEqual(cp, cl, "writeCr3" as usize, 8)) {
      node.resolvedIdx = BUILTIN_WRITE_CR3;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // invlpg(addr) -> BUILTIN_INVLPG (-70)
    if (bytesSliceEqual(cp, cl, "invlpg" as usize, 6)) {
      node.resolvedIdx = BUILTIN_INVLPG;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // rdmsr(msr) -> BUILTIN_RDMSR (-71)
    if (bytesSliceEqual(cp, cl, "rdmsr" as usize, 5)) {
      node.resolvedIdx = BUILTIN_RDMSR;
      node.resolvedType = TY_I64;
      return TY_I64;
    }
    // wrmsr(msr, val) -> BUILTIN_WRMSR (-72)
    if (bytesSliceEqual(cp, cl, "wrmsr" as usize, 5)) {
      node.resolvedIdx = BUILTIN_WRMSR;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // rdtsc() -> BUILTIN_RDTSC (-73)
    if (bytesSliceEqual(cp, cl, "rdtsc" as usize, 5)) {
      node.resolvedIdx = BUILTIN_RDTSC;
      node.resolvedType = TY_I64;
      return TY_I64;
    }
    // lidt(ptr) -> BUILTIN_LIDT (-74)
    if (bytesSliceEqual(cp, cl, "lidt" as usize, 4)) {
      node.resolvedIdx = BUILTIN_LIDT;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // lgdt(ptr) -> BUILTIN_LGDT (-75)
    if (bytesSliceEqual(cp, cl, "lgdt" as usize, 4)) {
      node.resolvedIdx = BUILTIN_LGDT;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // setBasepri(prio) -> BUILTIN_SET_BASEPRI (-77)
    if (bytesSliceEqual(cp, cl, "setBasepri" as usize, 10)) {
      node.resolvedIdx = BUILTIN_SET_BASEPRI;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // intTrigger(vec) -> BUILTIN_INT_TRIGGER (-78)
    if (bytesSliceEqual(cp, cl, "intTrigger" as usize, 10)) {
      node.resolvedIdx = BUILTIN_INT_TRIGGER;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // ltr(sel) -> BUILTIN_LTR (-79)
    if (bytesSliceEqual(cp, cl, "ltr" as usize, 3)) {
      node.resolvedIdx = BUILTIN_LTR;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // inl(port) -> BUILTIN_INL (-80)
    if (bytesSliceEqual(cp, cl, "inl" as usize, 3)) {
      node.resolvedIdx = BUILTIN_INL;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    // outl(port, val) -> BUILTIN_OUTL (-81)
    if (bytesSliceEqual(cp, cl, "outl" as usize, 4)) {
      node.resolvedIdx = BUILTIN_OUTL;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // readCr2() -> BUILTIN_READ_CR2 (-82)
    if (bytesSliceEqual(cp, cl, "readCr2" as usize, 7)) {
      node.resolvedIdx = BUILTIN_READ_CR2;
      node.resolvedType = TY_I64;
      return TY_I64;
    }
    // inw(port) -> BUILTIN_INW (-83)
    if (bytesSliceEqual(cp, cl, "inw" as usize, 3)) {
      node.resolvedIdx = BUILTIN_INW;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    // outw(port, val) -> BUILTIN_OUTW (-84)
    if (bytesSliceEqual(cp, cl, "outw" as usize, 4)) {
      node.resolvedIdx = BUILTIN_OUTW;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // syscall(nr, ...) -> BUILTIN_SYSCALL (-85)
    if (bytesSliceEqual(cp, cl, "syscall" as usize, 7)) {
      node.resolvedIdx = BUILTIN_SYSCALL;
      node.resolvedType = TY_I64;
      return TY_I64;
    }
    // targetMode() -> BUILTIN_TARGET_MODE (-86)
    if (bytesSliceEqual(cp, cl, "targetMode" as usize, 10)) {
      node.resolvedIdx = BUILTIN_TARGET_MODE;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    // callPtr(fnPtr, a0..a5) -> BUILTIN_CALL_PTR (-87)
    if (bytesSliceEqual(cp, cl, "callPtr" as usize, 7)) {
      node.resolvedIdx = BUILTIN_CALL_PTR;
      node.resolvedType = TY_I64;
      return TY_I64;
    }
    // embedBytes("path") -> BUILTIN_EMBED_BYTES (-88)
    if (bytesSliceEqual(cp, cl, "embedBytes" as usize, 10)) {
      node.resolvedIdx = BUILTIN_EMBED_BYTES;
      node.resolvedType = TY_USIZE;
      return TY_USIZE;
    }
    // __stackAlloc(size) -> BUILTIN_STACK_ALLOC (-89)
    if (bytesSliceEqual(cp, cl, "__stackAlloc" as usize, 12)) {
      if (node.firstChild != null) {
        this.checkExpr(node.firstChild);
      }
      node.resolvedIdx = BUILTIN_STACK_ALLOC;
      node.resolvedType = TY_USIZE;
      return TY_USIZE;
    }
    // __trap() -> BUILTIN_TRAP (-91)
    if (bytesSliceEqual(cp, cl, "__trap" as usize, 6)) {
      node.resolvedIdx = BUILTIN_TRAP;
      node.resolvedType = TY_NEVER;
      return TY_NEVER;
    }
    // vaStart() -> BUILTIN_VA_START
    if (bytesSliceEqual(cp, cl, "vaStart" as usize, 7)) {
      let nArgs = countBuiltinArgs(node.firstChild);
      if (nArgs != 0) {
        checkErrorCode(node, CheckError.ArityMismatch, 0, nArgs);
      }
      node.resolvedIdx = BUILTIN_VA_START;
      node.resolvedType = TY_PTR_U8;
      return TY_PTR_U8;
    }
    // vaEnd(ap) -> BUILTIN_VA_END
    if (bytesSliceEqual(cp, cl, "vaEnd" as usize, 5)) {
      let nArgs = countBuiltinArgs(node.firstChild);
      if (nArgs != 1) {
        checkErrorCode(node, CheckError.ArityMismatch, 1, nArgs);
      }
      if (node.firstChild != null) {
        this.checkExpr(node.firstChild);
      }
      node.resolvedIdx = BUILTIN_VA_END;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // setjmp(buf) -> BUILTIN_SETJMP
    if (bytesSliceEqual(cp, cl, "setjmp" as usize, 6)) {
      let nArgs = countBuiltinArgs(node.firstChild);
      if (nArgs != 1) {
        checkErrorCode(node, CheckError.ArityMismatch, 1, nArgs);
      }
      if (node.firstChild != null) {
        this.checkExpr(node.firstChild);
      }
      node.resolvedIdx = BUILTIN_SETJMP;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    // longjmp(buf, val) -> BUILTIN_LONGJMP
    if (bytesSliceEqual(cp, cl, "longjmp" as usize, 7)) {
      let nArgs = countBuiltinArgs(node.firstChild);
      if (nArgs != 2) {
        checkErrorCode(node, CheckError.ArityMismatch, 2, nArgs);
      }
      let ljArg0 = node.firstChild;
      if (ljArg0 != null) {
        this.checkExpr(ljArg0);
        let ljArg1 = ljArg0.next;
        if (ljArg1 != null) {
          this.checkExpr(ljArg1);
        }
      }
      node.resolvedIdx = BUILTIN_LONGJMP;
      node.resolvedType = TY_NEVER;
      return TY_NEVER;
    }
    // fieldsOf<T>() -> compile-time sequence of MetaField (reserved -196 in ir/types.ms)
    if (bytesSliceEqual(cp, cl, "fieldsOf" as usize, 8)) {
      let nArgs = countBuiltinArgs(node.firstChild);
      if (nArgs != 0) {
        checkErrorCode(node, CheckError.ArityMismatch, 0, nArgs);
        node.resolvedIdx = -196;
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      let elemTy = TY_USIZE;
      let mfPtr = this.findStruct("MetaField" as usize, 9);
      if (mfPtr != 0) {
        unsafe { elemTy = TY_STRUCT_BASE + (mfPtr as StructInfo).id; }
      }
      let fieldCount = 0;
      let ex = node.extra;
      if (ex != null && ex.kind == NodeKind.TypeNamed && ex.nameLen > 0) {
        let tgtPtr = this.findStruct(ex.namePtr, ex.nameLen);
        if (tgtPtr != 0) {
          unsafe {
            let fPtr = (tgtPtr as StructInfo).firstField;
            while (fPtr != 0) {
              fieldCount += 1;
              fPtr = (fPtr as FieldInfo).next;
            }
          }
        }
      }
      let seqTy = internArrayType(elemTy, fieldCount);
      node.resolvedIdx = -196;
      node.resolvedType = this.unwrapPhysicalType(seqTy);
      return seqTy;
    }
    return this.checkSimdBuiltinCall(node, cp, cl);
  }

  checkSimdVecBinary(node: AstNode, builtinId: i32, laneTy: i32): i32 {
    let fc = node.firstChild;
    if (countBuiltinArgs(fc) != 2 || fc == null || fc.next == null) {
      checkErrorCode(node, CheckError.ArityMismatch, 2, countBuiltinArgs(fc));
      node.resolvedIdx = builtinId;
      node.resolvedType = TY_ERROR;
      return TY_ERROR;
    }
    let a0 = fc;
    let a1 = fc.next;
    let ok = true;
    if (!isCompatibleSimdVec(laneTy, a0.resolvedType)) {
      checkErrorCode(a0, CheckError.TypeMismatch, laneTy, a0.resolvedType);
      ok = false;
    }
    if (!isCompatibleSimdVec(laneTy, a1.resolvedType)) {
      checkErrorCode(a1, CheckError.TypeMismatch, laneTy, a1.resolvedType);
      ok = false;
    }
    node.resolvedIdx = builtinId;
    node.resolvedType = laneTy if ok else TY_ERROR;
    return node.resolvedType;
  }

  checkSimdVecUnary(node: AstNode, builtinId: i32, laneTy: i32): i32 {
    let fc = node.firstChild;
    if (countBuiltinArgs(fc) != 1 || fc == null) {
      checkErrorCode(node, CheckError.ArityMismatch, 1, countBuiltinArgs(fc));
      node.resolvedIdx = builtinId;
      node.resolvedType = TY_ERROR;
      return TY_ERROR;
    }
    if (!isCompatibleSimdVec(laneTy, fc.resolvedType)) {
      checkErrorCode(fc, CheckError.TypeMismatch, laneTy, fc.resolvedType);
      node.resolvedIdx = builtinId;
      node.resolvedType = TY_ERROR;
      return TY_ERROR;
    }
    node.resolvedIdx = builtinId;
    node.resolvedType = laneTy;
    return laneTy;
  }

  checkFloatUnary(node: AstNode, builtinId: i32, floatTy: i32): i32 {
    let fc = node.firstChild;
    if (countBuiltinArgs(fc) != 1 || fc == null) {
      checkErrorCode(node, CheckError.ArityMismatch, 1, countBuiltinArgs(fc));
      node.resolvedIdx = builtinId;
      node.resolvedType = TY_ERROR;
      return TY_ERROR;
    }
    let sTy = this.unwrapPhysicalType(fc.resolvedType);
    if (floatTy == TY_F32 && sTy == TY_F64 && isSimdFloatLit(fc)) {
      fc.resolvedType = TY_F32;
      if (fc.kind == NodeKind.Unary && fc.left != null) fc.left.resolvedType = TY_F32;
      sTy = TY_F32;
    }
    if (sTy != TY_ERROR && sTy != floatTy) {
      checkErrorCode(fc, CheckError.TypeMismatch, floatTy, sTy);
      node.resolvedIdx = builtinId;
      node.resolvedType = TY_ERROR;
      return TY_ERROR;
    }
    node.resolvedIdx = builtinId;
    node.resolvedType = floatTy;
    return floatTy;
  }

  checkFloatBinary(node: AstNode, builtinId: i32, floatTy: i32): i32 {
    let fc = node.firstChild;
    if (countBuiltinArgs(fc) != 2 || fc == null || fc.next == null) {
      checkErrorCode(node, CheckError.ArityMismatch, 2, countBuiltinArgs(fc));
      node.resolvedIdx = builtinId;
      node.resolvedType = TY_ERROR;
      return TY_ERROR;
    }
    let a0 = fc;
    let a1 = fc.next;
    let t0 = this.unwrapPhysicalType(a0.resolvedType);
    let t1 = this.unwrapPhysicalType(a1.resolvedType);
    if (floatTy == TY_F32 && t0 == TY_F64 && isSimdFloatLit(a0)) {
      a0.resolvedType = TY_F32;
      if (a0.kind == NodeKind.Unary && a0.left != null) a0.left.resolvedType = TY_F32;
      t0 = TY_F32;
    }
    if (floatTy == TY_F32 && t1 == TY_F64 && isSimdFloatLit(a1)) {
      a1.resolvedType = TY_F32;
      if (a1.kind == NodeKind.Unary && a1.left != null) a1.left.resolvedType = TY_F32;
      t1 = TY_F32;
    }
    let ok = true;
    if (t0 != TY_ERROR && t0 != floatTy) {
      checkErrorCode(a0, CheckError.TypeMismatch, floatTy, t0);
      ok = false;
    }
    if (t1 != TY_ERROR && t1 != floatTy) {
      checkErrorCode(a1, CheckError.TypeMismatch, floatTy, t1);
      ok = false;
    }
    node.resolvedIdx = builtinId;
    node.resolvedType = floatTy if ok else TY_ERROR;
    return node.resolvedType;
  }

  checkSimdExtract(node: AstNode, builtinId: i32, vecTy: i32, elemTy: i32, laneCount: i32): i32 {
    let fc = node.firstChild;
    if (countBuiltinArgs(fc) != 2 || fc == null || fc.next == null) {
      checkErrorCode(node, CheckError.ArityMismatch, 2, countBuiltinArgs(fc));
      node.resolvedIdx = builtinId;
      node.resolvedType = TY_ERROR;
      return TY_ERROR;
    }
    let vArg = fc;
    let laneArg = fc.next;
    let ok = true;
    if (!isCompatibleSimdVec(vecTy, vArg.resolvedType)) {
      checkErrorCode(vArg, CheckError.TypeMismatch, vecTy, vArg.resolvedType);
      ok = false;
    }
    if (laneArg.kind == NodeKind.Int && laneArg.intVal64 == (laneArg.intVal as i64)) {
      let lane = laneArg.intVal;
      if (lane < 0 || lane >= laneCount) {
        checkErrorCode(laneArg, CheckError.InvalidOp, laneCount, lane);
        ok = false;
      }
    } else if (
      laneArg.kind == NodeKind.Unary &&
      laneArg.op == TK_MINUS &&
      laneArg.left != null &&
      laneArg.left.kind == NodeKind.Int
    ) {
      checkErrorCode(laneArg, CheckError.InvalidOp, laneCount, 0 - laneArg.left.intVal);
      ok = false;
    } else {
      checkErrorCode(laneArg, CheckError.StaticAssertNotConst, 0, 0);
      ok = false;
    }
    node.resolvedIdx = builtinId;
    node.resolvedType = elemTy if ok else TY_ERROR;
    return node.resolvedType;
  }

  checkSimdBuiltinCall(node: AstNode, cp: usize, cl: i32): i32 {
    if (cl < 6) return -1;
    unsafe { let c0 = (cp as u8*)[0] as i32;
    if (c0 != 's' && c0 != 'f' && c0 != 'i' && c0 != 'v') return -1; }

    // simdLoad128(ptr) -> TY_V128 (-100)
    if (bytesSliceEqual(cp, cl, "simdLoad128" as usize, 11)) {
      let fc = node.firstChild;
      if (countBuiltinArgs(fc) != 1 || fc == null) {
        checkErrorCode(node, CheckError.ArityMismatch, 1, countBuiltinArgs(fc));
        node.resolvedIdx = BUILTIN_SIMD_LOAD128;
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      let pTy = fc.resolvedType;
      if (pTy != TY_ERROR && !isPtrType(pTy) && pTy != TY_I32 && pTy != TY_U32) {
        checkErrorCode(fc, CheckError.TypeMismatch, TY_USIZE, pTy);
        node.resolvedIdx = BUILTIN_SIMD_LOAD128;
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      node.resolvedIdx = BUILTIN_SIMD_LOAD128;
      node.resolvedType = TY_V128;
      return TY_V128;
    }

    // simdStore128(ptr, val) -> TY_VOID (-101)
    if (bytesSliceEqual(cp, cl, "simdStore128" as usize, 12)) {
      let fc = node.firstChild;
      if (countBuiltinArgs(fc) != 2 || fc == null || fc.next == null) {
        checkErrorCode(node, CheckError.ArityMismatch, 2, countBuiltinArgs(fc));
        node.resolvedIdx = BUILTIN_SIMD_STORE128;
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      let pTy = fc.resolvedType;
      let vArg = fc.next;
      let ok = true;
      if (pTy != TY_ERROR && !isPtrType(pTy) && pTy != TY_I32 && pTy != TY_U32) {
        checkErrorCode(fc, CheckError.TypeMismatch, TY_USIZE, pTy);
        ok = false;
      }
      if (!isCompatibleSimdVec(TY_V128, vArg.resolvedType)) {
        checkErrorCode(vArg, CheckError.TypeMismatch, TY_V128, vArg.resolvedType);
        ok = false;
      }
      node.resolvedIdx = BUILTIN_SIMD_STORE128;
      node.resolvedType = TY_VOID if ok else TY_ERROR;
      return node.resolvedType;
    }

    // f32x4* (-102..-109)
    if (cl >= 8 && bytesSliceEqual(cp, 5, "f32x4" as usize, 5)) {
      if (bytesSliceEqual(cp, cl, "f32x4Splat" as usize, 10)) {
        let fc = node.firstChild;
        if (countBuiltinArgs(fc) != 1 || fc == null) {
          checkErrorCode(node, CheckError.ArityMismatch, 1, countBuiltinArgs(fc));
          node.resolvedIdx = BUILTIN_F32X4_SPLAT;
          node.resolvedType = TY_ERROR;
          return TY_ERROR;
        }
        let sTy = this.unwrapPhysicalType(fc.resolvedType);
        if (sTy == TY_F64 && isSimdFloatLit(fc)) {
          fc.resolvedType = TY_F32;
          if (fc.kind == NodeKind.Unary && fc.left != null) fc.left.resolvedType = TY_F32;
          sTy = TY_F32;
        }
        if (sTy != TY_ERROR && sTy != TY_F32) {
          checkErrorCode(fc, CheckError.TypeMismatch, TY_F32, sTy);
          node.resolvedIdx = BUILTIN_F32X4_SPLAT;
          node.resolvedType = TY_ERROR;
          return TY_ERROR;
        }
        node.resolvedIdx = BUILTIN_F32X4_SPLAT;
        node.resolvedType = TY_F32X4;
        return TY_F32X4;
      }
      if (bytesSliceEqual(cp, cl, "f32x4Add" as usize, 8)) return this.checkSimdVecBinary(node, BUILTIN_F32X4_ADD, TY_F32X4);
      if (bytesSliceEqual(cp, cl, "f32x4Sub" as usize, 8)) return this.checkSimdVecBinary(node, BUILTIN_F32X4_SUB, TY_F32X4);
      if (bytesSliceEqual(cp, cl, "f32x4Mul" as usize, 8)) return this.checkSimdVecBinary(node, BUILTIN_F32X4_MUL, TY_F32X4);
      if (bytesSliceEqual(cp, cl, "f32x4Div" as usize, 8)) return this.checkSimdVecBinary(node, BUILTIN_F32X4_DIV, TY_F32X4);
      if (bytesSliceEqual(cp, cl, "f32x4Min" as usize, 8)) return this.checkSimdVecBinary(node, BUILTIN_F32X4_MIN, TY_F32X4);
      if (bytesSliceEqual(cp, cl, "f32x4Max" as usize, 8)) return this.checkSimdVecBinary(node, BUILTIN_F32X4_MAX, TY_F32X4);
      if (bytesSliceEqual(cp, cl, "f32x4Sqrt" as usize, 9)) return this.checkSimdVecUnary(node, BUILTIN_F32X4_SQRT, TY_F32X4);
      if (bytesSliceEqual(cp, cl, "f32x4Abs" as usize, 8)) return this.checkSimdVecUnary(node, BUILTIN_F32X4_ABS, TY_F32X4);
      if (bytesSliceEqual(cp, cl, "f32x4Neg" as usize, 8)) return this.checkSimdVecUnary(node, BUILTIN_F32X4_NEG, TY_F32X4);
      if (bytesSliceEqual(cp, cl, "f32x4Floor" as usize, 10)) return this.checkSimdVecUnary(node, BUILTIN_F32X4_FLOOR, TY_F32X4);
      if (bytesSliceEqual(cp, cl, "f32x4Ceil" as usize, 9)) return this.checkSimdVecUnary(node, BUILTIN_F32X4_CEIL, TY_F32X4);
      if (bytesSliceEqual(cp, cl, "f32x4Trunc" as usize, 10)) return this.checkSimdVecUnary(node, BUILTIN_F32X4_TRUNC, TY_F32X4);
      if (bytesSliceEqual(cp, cl, "f32x4Nearest" as usize, 12)) return this.checkSimdVecUnary(node, BUILTIN_F32X4_NEAREST, TY_F32X4);
      if (bytesSliceEqual(cp, cl, "f32x4Extract" as usize, 12)) return this.checkSimdExtract(node, BUILTIN_F32X4_EXTRACT, TY_F32X4, TY_F32, 4);
      return -1;
    }

    // f64x2* (-110..-115, -173..-181)
    if (cl >= 8 && bytesSliceEqual(cp, 5, "f64x2" as usize, 5)) {
      if (bytesSliceEqual(cp, cl, "f64x2Splat" as usize, 10)) {
        let fc = node.firstChild;
        if (countBuiltinArgs(fc) != 1 || fc == null) {
          checkErrorCode(node, CheckError.ArityMismatch, 1, countBuiltinArgs(fc));
          node.resolvedIdx = BUILTIN_F64X2_SPLAT;
          node.resolvedType = TY_ERROR;
          return TY_ERROR;
        }
        let sTy = this.unwrapPhysicalType(fc.resolvedType);
        if (sTy != TY_ERROR && sTy != TY_F64 && sTy != TY_F32) {
          checkErrorCode(fc, CheckError.TypeMismatch, TY_F64, sTy);
          node.resolvedIdx = BUILTIN_F64X2_SPLAT;
          node.resolvedType = TY_ERROR;
          return TY_ERROR;
        }
        node.resolvedIdx = BUILTIN_F64X2_SPLAT;
        node.resolvedType = TY_F64X2;
        return TY_F64X2;
      }
      if (bytesSliceEqual(cp, cl, "f64x2Add" as usize, 8)) return this.checkSimdVecBinary(node, BUILTIN_F64X2_ADD, TY_F64X2);
      if (bytesSliceEqual(cp, cl, "f64x2Sub" as usize, 8)) return this.checkSimdVecBinary(node, BUILTIN_F64X2_SUB, TY_F64X2);
      if (bytesSliceEqual(cp, cl, "f64x2Mul" as usize, 8)) return this.checkSimdVecBinary(node, BUILTIN_F64X2_MUL, TY_F64X2);
      if (bytesSliceEqual(cp, cl, "f64x2Div" as usize, 8)) return this.checkSimdVecBinary(node, BUILTIN_F64X2_DIV, TY_F64X2);
      if (bytesSliceEqual(cp, cl, "f64x2Min" as usize, 8)) return this.checkSimdVecBinary(node, BUILTIN_F64X2_MIN, TY_F64X2);
      if (bytesSliceEqual(cp, cl, "f64x2Max" as usize, 8)) return this.checkSimdVecBinary(node, BUILTIN_F64X2_MAX, TY_F64X2);
      if (bytesSliceEqual(cp, cl, "f64x2Sqrt" as usize, 9)) return this.checkSimdVecUnary(node, BUILTIN_F64X2_SQRT, TY_F64X2);
      if (bytesSliceEqual(cp, cl, "f64x2Abs" as usize, 8)) return this.checkSimdVecUnary(node, BUILTIN_F64X2_ABS, TY_F64X2);
      if (bytesSliceEqual(cp, cl, "f64x2Neg" as usize, 8)) return this.checkSimdVecUnary(node, BUILTIN_F64X2_NEG, TY_F64X2);
      if (bytesSliceEqual(cp, cl, "f64x2Floor" as usize, 10)) return this.checkSimdVecUnary(node, BUILTIN_F64X2_FLOOR, TY_F64X2);
      if (bytesSliceEqual(cp, cl, "f64x2Ceil" as usize, 9)) return this.checkSimdVecUnary(node, BUILTIN_F64X2_CEIL, TY_F64X2);
      if (bytesSliceEqual(cp, cl, "f64x2Trunc" as usize, 10)) return this.checkSimdVecUnary(node, BUILTIN_F64X2_TRUNC, TY_F64X2);
      if (bytesSliceEqual(cp, cl, "f64x2Nearest" as usize, 12)) return this.checkSimdVecUnary(node, BUILTIN_F64X2_NEAREST, TY_F64X2);
      if (bytesSliceEqual(cp, cl, "f64x2Extract" as usize, 12)) return this.checkSimdExtract(node, BUILTIN_F64X2_EXTRACT, TY_F64X2, TY_F64, 2);
      return -1;
    }

    // f64* (-140..-148)
    if (cl >= 6 && bytesSliceEqual(cp, 3, "f64" as usize, 3)) {
      if (bytesSliceEqual(cp, cl, "f64Sqrt" as usize, 7)) return this.checkFloatUnary(node, BUILTIN_F64_SQRT, TY_F64);
      if (bytesSliceEqual(cp, cl, "f64Floor" as usize, 8)) return this.checkFloatUnary(node, BUILTIN_F64_FLOOR, TY_F64);
      if (bytesSliceEqual(cp, cl, "f64Ceil" as usize, 7)) return this.checkFloatUnary(node, BUILTIN_F64_CEIL, TY_F64);
      if (bytesSliceEqual(cp, cl, "f64Nearest" as usize, 10)) return this.checkFloatUnary(node, BUILTIN_F64_NEAREST, TY_F64);
      if (bytesSliceEqual(cp, cl, "f64Trunc" as usize, 8)) return this.checkFloatUnary(node, BUILTIN_F64_TRUNC, TY_F64);
      if (bytesSliceEqual(cp, cl, "f64Abs" as usize, 6)) return this.checkFloatUnary(node, BUILTIN_F64_ABS, TY_F64);
      if (bytesSliceEqual(cp, cl, "f64Min" as usize, 6)) return this.checkFloatBinary(node, BUILTIN_F64_MIN, TY_F64);
      if (bytesSliceEqual(cp, cl, "f64Max" as usize, 6)) return this.checkFloatBinary(node, BUILTIN_F64_MAX, TY_F64);
      if (bytesSliceEqual(cp, cl, "f64Copysign" as usize, 11)) return this.checkFloatBinary(node, BUILTIN_F64_COPYSIGN, TY_F64);
      return -1;
    }

    // f32* (-149..-157)
    if (cl >= 6 && bytesSliceEqual(cp, 3, "f32" as usize, 3)) {
      if (bytesSliceEqual(cp, cl, "f32Sqrt" as usize, 7)) return this.checkFloatUnary(node, BUILTIN_F32_SQRT, TY_F32);
      if (bytesSliceEqual(cp, cl, "f32Floor" as usize, 8)) return this.checkFloatUnary(node, BUILTIN_F32_FLOOR, TY_F32);
      if (bytesSliceEqual(cp, cl, "f32Ceil" as usize, 7)) return this.checkFloatUnary(node, BUILTIN_F32_CEIL, TY_F32);
      if (bytesSliceEqual(cp, cl, "f32Nearest" as usize, 10)) return this.checkFloatUnary(node, BUILTIN_F32_NEAREST, TY_F32);
      if (bytesSliceEqual(cp, cl, "f32Trunc" as usize, 8)) return this.checkFloatUnary(node, BUILTIN_F32_TRUNC, TY_F32);
      if (bytesSliceEqual(cp, cl, "f32Abs" as usize, 6)) return this.checkFloatUnary(node, BUILTIN_F32_ABS, TY_F32);
      if (bytesSliceEqual(cp, cl, "f32Min" as usize, 6)) return this.checkFloatBinary(node, BUILTIN_F32_MIN, TY_F32);
      if (bytesSliceEqual(cp, cl, "f32Max" as usize, 6)) return this.checkFloatBinary(node, BUILTIN_F32_MAX, TY_F32);
      if (bytesSliceEqual(cp, cl, "f32Copysign" as usize, 11)) return this.checkFloatBinary(node, BUILTIN_F32_COPYSIGN, TY_F32);
      return -1;
    }

    // i32x4* (-116..-123)
    if (cl >= 7 && bytesSliceEqual(cp, 5, "i32x4" as usize, 5)) {
      if (bytesSliceEqual(cp, cl, "i32x4Splat" as usize, 10)) {
        let fc = node.firstChild;
        if (countBuiltinArgs(fc) != 1 || fc == null) {
          checkErrorCode(node, CheckError.ArityMismatch, 1, countBuiltinArgs(fc));
          node.resolvedIdx = BUILTIN_I32X4_SPLAT;
          node.resolvedType = TY_ERROR;
          return TY_ERROR;
        }
        let sTy = this.unwrapPhysicalType(fc.resolvedType);
        if (sTy != TY_ERROR && !isSimdIntCompat(sTy)) {
          checkErrorCode(fc, CheckError.TypeMismatch, TY_I32, sTy);
          node.resolvedIdx = BUILTIN_I32X4_SPLAT;
          node.resolvedType = TY_ERROR;
          return TY_ERROR;
        }
        node.resolvedIdx = BUILTIN_I32X4_SPLAT;
        node.resolvedType = TY_I32X4;
        return TY_I32X4;
      }
      if (bytesSliceEqual(cp, cl, "i32x4Add" as usize, 8)) return this.checkSimdVecBinary(node, BUILTIN_I32X4_ADD, TY_I32X4);
      if (bytesSliceEqual(cp, cl, "i32x4Sub" as usize, 8)) return this.checkSimdVecBinary(node, BUILTIN_I32X4_SUB, TY_I32X4);
      if (bytesSliceEqual(cp, cl, "i32x4Mul" as usize, 8)) return this.checkSimdVecBinary(node, BUILTIN_I32X4_MUL, TY_I32X4);
      if (bytesSliceEqual(cp, cl, "i32x4And" as usize, 8)) return this.checkSimdVecBinary(node, BUILTIN_I32X4_AND, TY_I32X4);
      if (bytesSliceEqual(cp, cl, "i32x4Or" as usize, 7)) return this.checkSimdVecBinary(node, BUILTIN_I32X4_OR, TY_I32X4);
      if (bytesSliceEqual(cp, cl, "i32x4Xor" as usize, 8)) return this.checkSimdVecBinary(node, BUILTIN_I32X4_XOR, TY_I32X4);
      if (bytesSliceEqual(cp, cl, "i32x4MinS" as usize, 9)) return this.checkSimdVecBinary(node, BUILTIN_I32X4_MIN_S, TY_I32X4);
      if (bytesSliceEqual(cp, cl, "i32x4MaxS" as usize, 9)) return this.checkSimdVecBinary(node, BUILTIN_I32X4_MAX_S, TY_I32X4);
      if (bytesSliceEqual(cp, cl, "i32x4Abs" as usize, 8)) return this.checkSimdVecUnary(node, BUILTIN_I32X4_ABS, TY_I32X4);
      if (bytesSliceEqual(cp, cl, "i32x4Neg" as usize, 8)) return this.checkSimdVecUnary(node, BUILTIN_I32X4_NEG, TY_I32X4);
      if (bytesSliceEqual(cp, cl, "i32x4Extract" as usize, 12)) return this.checkSimdExtract(node, BUILTIN_I32X4_EXTRACT, TY_I32X4, TY_I32, 4);
      return -1;
    }

    // v128* (-124..-127)
    if (cl >= 6 && bytesSliceEqual(cp, 4, "v128" as usize, 4)) {
      if (bytesSliceEqual(cp, cl, "v128And" as usize, 7)) return this.checkSimdVecBinary(node, BUILTIN_V128_AND, TY_V128);
      if (bytesSliceEqual(cp, cl, "v128Or" as usize, 6)) return this.checkSimdVecBinary(node, BUILTIN_V128_OR, TY_V128);
      if (bytesSliceEqual(cp, cl, "v128Xor" as usize, 7)) return this.checkSimdVecBinary(node, BUILTIN_V128_XOR, TY_V128);
      if (bytesSliceEqual(cp, cl, "v128Not" as usize, 7)) {
        let fc = node.firstChild;
        if (countBuiltinArgs(fc) != 1 || fc == null) {
          checkErrorCode(node, CheckError.ArityMismatch, 1, countBuiltinArgs(fc));
          node.resolvedIdx = BUILTIN_V128_NOT;
          node.resolvedType = TY_ERROR;
          return TY_ERROR;
        }
        if (!isCompatibleSimdVec(TY_V128, fc.resolvedType)) {
          checkErrorCode(fc, CheckError.TypeMismatch, TY_V128, fc.resolvedType);
          node.resolvedIdx = BUILTIN_V128_NOT;
          node.resolvedType = TY_ERROR;
          return TY_ERROR;
        }
        node.resolvedIdx = BUILTIN_V128_NOT;
        node.resolvedType = TY_V128;
        return TY_V128;
      }
    }

    return -1;
  }

  isSyncPrimitiveStructName(namePtr: usize, nameLen: i32): bool {
    let p = namePtr;
    let l = nameLen;
    unsafe { if (l > 3 && (p as u8*)[0] == ('_' as u8) && (p as u8*)[1] == ('m' as u8)) {
      let k = 2;
      while (k < l && (p as u8*)[k] >= ('0' as u8) && (p as u8*)[k] <= ('9' as u8)) k += 1;
      if (k < l && k > 2 && (p as u8*)[k] == ('_' as u8)) {
        p = p + ((k + 1) as usize);
        l = l - (k + 1);
      }
    } }
    if (l <= 0) return false;
    // Exact sync primitive class names.
    if (l == 5 && bytesSliceEqual(p, l, "Mutex" as usize, 5)) return true;
    if (l == 6 && bytesSliceEqual(p, l, "RwLock" as usize, 6)) return true;
    if (l == 4 && bytesSliceEqual(p, l, "Once" as usize, 4)) return true;
    if (l == 6 && bytesSliceEqual(p, l, "Parker" as usize, 6)) return true;
    if (l == 7 && bytesSliceEqual(p, l, "Barrier" as usize, 7)) return true;
    if (l == 7 && bytesSliceEqual(p, l, "Condvar" as usize, 7)) return true;
    if (l == 9 && bytesSliceEqual(p, l, "Semaphore" as usize, 9)) return true;
    // Generic sync primitive base or monomorphized (`Name` or `Name__*`).
    if (l == 6 && bytesSliceEqual(p, l, "Atomic" as usize, 6)) return true;
    if (l > 8 && bytesSliceEqual(p, 8, "Atomic__" as usize, 8)) return true;
    if (l == 6 && bytesSliceEqual(p, l, "Locked" as usize, 6)) return true;
    if (l > 8 && bytesSliceEqual(p, 8, "Locked__" as usize, 8)) return true;
    if (l == 8 && bytesSliceEqual(p, l, "RwLocked" as usize, 8)) return true;
    if (l > 10 && bytesSliceEqual(p, 10, "RwLocked__" as usize, 10)) return true;
    if (l == 7 && bytesSliceEqual(p, l, "Channel" as usize, 7)) return true;
    if (l > 9 && bytesSliceEqual(p, 9, "Channel__" as usize, 9)) return true;
    if (l == 8 && bytesSliceEqual(p, l, "SpscRing" as usize, 8)) return true;
    if (l > 10 && bytesSliceEqual(p, 10, "SpscRing__" as usize, 10)) return true;
    if (l == 8 && bytesSliceEqual(p, l, "OnceLock" as usize, 8)) return true;
    if (l > 10 && bytesSliceEqual(p, 10, "OnceLock__" as usize, 10)) return true;
    if (l == 6 && bytesSliceEqual(p, l, "Future" as usize, 6)) return true;
    if (l > 8 && bytesSliceEqual(p, 8, "Future__" as usize, 8)) return true;
    if (l == 7 && bytesSliceEqual(p, l, "Promise" as usize, 7)) return true;
    if (l > 9 && bytesSliceEqual(p, 9, "Promise__" as usize, 9)) return true;
    if (l == 17 && bytesSliceEqual(p, l, "ConcurrentHashMap" as usize, 17)) return true;
    if (l > 19 && bytesSliceEqual(p, 19, "ConcurrentHashMap__" as usize, 19)) return true;
    return false;
  }

  isValueStructDecl(prog: AstNode, namePtr: usize, nameLen: i32): bool {
    if (nameLen <= 0) return false;
    let cur = prog.firstChild;
    while (cur != null) {
      if (
        cur.kind == NodeKind.Struct &&
        cur.nameLen == nameLen &&
        bytesSliceEqual(cur.namePtr, cur.nameLen, namePtr, nameLen)
      ) {
        return true;
      }
      cur = cur.next;
    }
    return false;
  }

  isTypeSendInner(prog: AstNode, ty: i32, visited: i32*, depth: i32): bool {
    if (isSendScalarType(ty)) return true;
    if (isNullableType(ty)) return this.isTypeSendInner(prog, unwrapNullable(ty), visited, depth);
    if (isUnitType(ty)) return this.isTypeSendInner(prog, unitBaseType(ty), visited, depth);
    if (isArrayType(ty)) return this.isTypeSendInner(prog, arrayElemType(ty), visited, depth);
    if (isTypedPtr(ty)) return false;
    if (isFnType(ty)) return false;
    if (isNewtypeId(ty)) {
      if (depth >= 16) return false;
      let u = this.unwrapNewtypeOnce(ty);
      if (u == ty) return true;
      return this.isTypeSendInner(prog, u, visited, depth + 1);
    }
    if (isStructId(ty)) {
      let stId = ty - TY_STRUCT_BASE;
      let stPtr = this.findStructById(stId);
      if (stPtr == 0) return false;
      unsafe { let st = stPtr as StructInfo;
      if (
        this.isSyncPrimitiveStructName(st.namePtr, st.nameLen) ||
        declHasMarkerInterface(prog, st.namePtr, st.nameLen, "Send" as usize, 4) ||
        declHasMarkerInterface(prog, st.namePtr, st.nameLen, "Sync" as usize, 4)
      ) {
        return true;
      }
      let vi = 0;
      while (vi < depth) {
        if (visited[vi] == stId) return true;
        vi += 1;
      }
      if (depth >= 32) return false;
      visited[depth] = stId;
      let fPtr = st.firstField;
      while (fPtr != 0) {
        let f = fPtr as FieldInfo;
        let fTy = f.nominalTypeId if f.nominalTypeId != 0 else f.typeId;
        if (!this.isTypeSendInner(prog, fTy, visited, depth + 1)) {
          return false;
        }
        fPtr = f.next;
      } }
      return true;
    }
    return false;
  }

  isTypeSend(prog: AstNode, ty: i32): bool {
    let mark = scratchMark();
    unsafe { let visited = scratchAlloc(32 * 4) as i32*;
    let ok = this.isTypeSendInner(prog, ty, visited, 0);
    scratchReset(mark);
    return ok; }
  }

  isTypeSyncInner(prog: AstNode, ty: i32, visited: i32*, depth: i32): bool {
    if (isSendScalarType(ty)) return true;
    if (isNullableType(ty)) return this.isTypeSyncInner(prog, unwrapNullable(ty), visited, depth);
    if (isUnitType(ty)) return this.isTypeSyncInner(prog, unitBaseType(ty), visited, depth);
    if (isArrayType(ty)) return this.isTypeSyncInner(prog, arrayElemType(ty), visited, depth);
    if (isTypedPtr(ty)) return false;
    if (isFnType(ty)) return false;
    if (isNewtypeId(ty)) {
      if (depth >= 16) return false;
      let u = this.unwrapNewtypeOnce(ty);
      if (u == ty) return true;
      return this.isTypeSyncInner(prog, u, visited, depth + 1);
    }
    if (isStructId(ty)) {
      let stId = ty - TY_STRUCT_BASE;
      let stPtr = this.findStructById(stId);
      if (stPtr == 0) return false;
      unsafe { let st = stPtr as StructInfo;
      if (
        this.isSyncPrimitiveStructName(st.namePtr, st.nameLen) ||
        declHasMarkerInterface(prog, st.namePtr, st.nameLen, "Sync" as usize, 4)
      ) {
        return true;
      }
      if (!this.isValueStructDecl(prog, st.namePtr, st.nameLen)) {
        return false;
      }
      let vi = 0;
      while (vi < depth) {
        if (visited[vi] == stId) return true;
        vi += 1;
      }
      if (depth >= 32) return false;
      visited[depth] = stId;
      let fPtr = st.firstField;
      while (fPtr != 0) {
        let f = fPtr as FieldInfo;
        let fTy = f.nominalTypeId if f.nominalTypeId != 0 else f.typeId;
        if (!this.isTypeSyncInner(prog, fTy, visited, depth + 1)) {
          return false;
        }
        fPtr = f.next;
      } }
      return true;
    }
    return false;
  }

  isTypeSync(prog: AstNode, ty: i32): bool {
    let mark = scratchMark();
    unsafe { let visited = scratchAlloc(32 * 4) as i32*;
    let ok = this.isTypeSyncInner(prog, ty, visited, 0);
    scratchReset(mark);
    return ok; }
  }

  checkThreadSpawnSendNode(prog: AstNode, node: AstNode?): void {
    if (node == null) return;
    let k = node.kind;
    if (k == NodeKind.TypeNamed) return;
    if (k == NodeKind.Call) {
      let callee = node.left;
      let isSpawn =
        node.resolvedIdx == BUILTIN_THREAD_SPAWN ||
        (
          callee != null &&
          callee.kind == NodeKind.Ident &&
          callee.nameLen == 11 &&
          bytesSliceEqual(callee.namePtr, callee.nameLen, "threadSpawn" as usize, 11)
        );
      if (isSpawn) {
        let a0 = node.firstChild;
        let a1 = a0.next if a0 != null else null;
        let a2 = a1.next if a1 != null else null;
        if (a2 != null) {
          let argTy = a2.resolvedType;
          if (argTy == TY_VOID) {
            // If checkExprCall skipped setting resolvedIdx (ri=0), fallback-infer arg2's type.
            argTy = this.checkExpr(a2);
          }
          let ok = false;
          if (isTypedPtr(argTy)) {
            let elemTy = ptrElemType(argTy);
            if (isStructId(elemTy)) {
              ok = this.isTypeSync(prog, elemTy);
            }
          } else {
            ok = this.isTypeSend(prog, argTy);
          }
          if (!ok) {
            emitNonSendSpawnError(this, a2, argTy);
          }
        }
      }
    }
    this.checkThreadSpawnSendNode(prog, node.left);
    this.checkThreadSpawnSendNode(prog, node.right);
    this.checkThreadSpawnSendNode(prog, node.extra);
    let ch = node.firstChild;
    while (ch != null) {
      this.checkThreadSpawnSendNode(prog, ch);
      ch = ch.next;
    }
  }

  checkThreadSpawnSend(prog: AstNode): void {
    let decl = prog.firstChild;
    while (decl != null) {
      if (decl.kind == NodeKind.Fn && decl.right != null) {
        this.checkThreadSpawnSendNode(prog, decl.right);
      } else if (decl.kind == NodeKind.GlobalLet && decl.right != null) {
        this.checkThreadSpawnSendNode(prog, decl.right);
      } else if (decl.kind == NodeKind.ExprStmt && decl.left != null) {
        this.checkThreadSpawnSendNode(prog, decl.left);
      }
      decl = decl.next;
    }
  }

}

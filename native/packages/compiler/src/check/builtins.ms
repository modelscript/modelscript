// SPDX-License-Identifier: AGPL-3.0-or-later
// Builtin intrinsic call type-checking (load/store, atomics, SIMD/GPU, volatile, reflection).
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { alloc } from "@modelscript/std/mem/arena";
import { AstNode, NodeKind } from "../ir/ast";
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
  FieldInfo,
  fnTypeParamCount,
  FunctionInfo,
  GlobalInfo,
  isFnType,
  isNewtypeId,
  isPtrType,
  isStructId,
  isTypedPtr,
  LocalInfo,
  makePtrType,
  NewtypeInfo,
  ptrElemType,
  StringLiteralEntry,
  StructInfo,
  TY_BOOL,
  TY_ERROR,
  TY_F32,
  TY_F64,
  TY_I32,
  TY_I64,
  TY_NEVER,
  TY_STR,
  TY_U32,
  TY_U64,
  TY_U8,
  TY_USIZE,
  TY_VOID,
  BUILTIN_ATOMIC_ADD,
  BUILTIN_ATOMIC_AND,
  BUILTIN_ATOMIC_CAS,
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
  BUILTIN_CHANGETYPE,
  BUILTIN_FENCE,
  BUILTIN_IO_BARRIER,
  BUILTIN_LOAD,
  BUILTIN_STACK_ALLOC,
  BUILTIN_STORE,
  BUILTIN_SYMBOLIC,
  BUILTIN_THREAD_ID_X,
  BUILTIN_THREAD_ID_Y,
  BUILTIN_THREAD_ID_Z,
  BUILTIN_THREAD_YIELD,
  BUILTIN_TRAP,
  BUILTIN_VOLATILE_LOAD,
  BUILTIN_VOLATILE_STORE,
} from "../ir/types";
import {
  CheckContext,
  typeByteSize,
} from "../ir/symbols";
import { CheckError, checkError, checkErrorCode } from "./diag";

function isValidAtomicElemType(ty: i32): bool {
  return (
    ty == TY_I32 ||
    ty == TY_U32 ||
    ty == TY_I64 ||
    ty == TY_U64 ||
    ty == TY_USIZE
  );
}

export extend CheckContext {
  checkAtomicTypes(node: AstNode, ty: i32, fc: AstNode?, checkValArg: bool): i32 {
    let physTy = this.unwrapPhysicalType(ty);
    if (physTy != TY_ERROR && !isValidAtomicElemType(physTy)) {
      checkErrorCode(node, CheckError.TypeMismatch, TY_I32, physTy);
      return TY_ERROR;
    }
    if (fc != null && fc.resolvedType != TY_ERROR && !isPtrType(fc.resolvedType) && fc.resolvedType != TY_I32 && fc.resolvedType != TY_U32) {
      checkErrorCode(fc, CheckError.TypeMismatch, TY_USIZE, fc.resolvedType);
      return TY_ERROR;
    }
    if (checkValArg && node.extra == null && fc != null && fc.resolvedType == TY_USIZE) {
      let valArg = fc.next;
      if (valArg != null && valArg.resolvedType != TY_ERROR) {
        let vPhys = this.unwrapPhysicalType(valArg.resolvedType);
        if (!isValidAtomicElemType(vPhys)) {
          checkErrorCode(valArg, CheckError.TypeMismatch, TY_I32, vPhys);
          return TY_ERROR;
        }
      }
    }
    return physTy;
  }

  checkBuiltinCall(node: AstNode, cp: usize, cl: i32): i32 {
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
      let ty = this.resolveTypeNode(ex) if ex != null else TY_I32;
      if (ex == null && fc != null) {
        let pTy = fc.resolvedType;
        if (isPtrType(pTy)) ty = ptrElemType(pTy);
      }
      let physTy = this.checkAtomicTypes(node, ty, fc, false);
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
      let ty = this.resolveTypeNode(ex) if ex != null else TY_I32;
      if (ex == null && fc != null) {
        let pTy = fc.resolvedType;
        if (isPtrType(pTy)) ty = ptrElemType(pTy);
      }
      let physTy = this.checkAtomicTypes(node, ty, fc, true);
      if (ex != null && physTy != TY_ERROR) ex.resolvedType = physTy;
      node.resolvedIdx = BUILTIN_ATOMIC_STORE;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // atomicCas<T>(ptr, expected, desired, order) -> -22
    if (bytesSliceEqual(cp, cl, "atomicCas" as usize, 9)) {
      let ex = node.extra;
      let fc = node.firstChild;
      let ty = this.resolveTypeNode(ex) if ex != null else TY_I32;
      if (ex == null && fc != null) {
        let pTy = fc.resolvedType;
        if (isPtrType(pTy)) ty = ptrElemType(pTy);
      }
      let physTy = this.checkAtomicTypes(node, ty, fc, true);
      if (physTy == TY_ERROR) {
        node.resolvedIdx = BUILTIN_ATOMIC_CAS;
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      if (ex != null) ex.resolvedType = physTy;
      node.resolvedIdx = BUILTIN_ATOMIC_CAS;
      node.resolvedType = physTy;
      return ty;
    }
    // atomicAdd<T>(ptr, delta, order) -> -23
    if (bytesSliceEqual(cp, cl, "atomicAdd" as usize, 9)) {
      let ex = node.extra;
      let fc = node.firstChild;
      let ty = this.resolveTypeNode(ex) if ex != null else TY_I32;
      if (ex == null && fc != null) {
        let pTy = fc.resolvedType;
        if (isPtrType(pTy)) ty = ptrElemType(pTy);
      }
      let physTy = this.checkAtomicTypes(node, ty, fc, true);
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
      node.resolvedIdx = BUILTIN_FENCE;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // atomicWait32(ptr, expected, timeoutNs) -> -25
    if (bytesSliceEqual(cp, cl, "atomicWait32" as usize, 12)) {
      let fc = node.firstChild;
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
      let ty = this.resolveTypeNode(ex) if ex != null else TY_I32;
      if (ex == null && fc != null) {
        let pTy = fc.resolvedType;
        if (isPtrType(pTy)) ty = ptrElemType(pTy);
      }
      let physTy = this.checkAtomicTypes(node, ty, fc, true);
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
      if (fc != null && isTypedPtr(fc.resolvedType)) {
        let ePhys = this.unwrapPhysicalType(ptrElemType(fc.resolvedType));
        if (ePhys != TY_ERROR && ePhys != TY_I64 && ePhys != TY_U64) {
          checkErrorCode(fc, CheckError.TypeMismatch, TY_I64, ePhys);
        }
      }
      node.resolvedIdx = BUILTIN_ATOMIC_WAIT64;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    // subgroup_ballot(pred) -> -53
    if (bytesSliceEqual(cp, cl, "subgroup_ballot" as usize, 15)) {
      node.resolvedIdx = -53;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    // threadId() -> -54
    if (bytesSliceEqual(cp, cl, "threadId" as usize, 8)) {
      node.resolvedIdx = -54;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    // callIndirect1(fnPtr, arg0) -> -55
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
    // callIndirectRange(fnPtr, lo, hi, this) -> -56
    if (cl == 17 && bytesSliceEqual(cp, 6, "callIn" as usize, 6) && bytesSliceEqual(cp + 6, 10, "directRang" as usize, 10) && (cp as u8*)[16] == 'e') {
      node.resolvedIdx = BUILTIN_CALL_INDIRECT_RANGE;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    // workgroupLoadF32(idx) -> -39
    if (bytesSliceEqual(cp, cl, "workgroupLoadF32" as usize, 16)) {
      node.resolvedIdx = -39;
      node.resolvedType = TY_F32;
      return TY_F32;
    }
    // workgroupStoreF32(idx, val) -> -40
    if (bytesSliceEqual(cp, cl, "workgroupStoreF32" as usize, 17)) {
      node.resolvedIdx = -40;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // thread_id_x / y / z -> BUILTIN_THREAD_ID_X / Y / Z
    if (cl == 11 && bytesSliceEqual(cp, 10, "thread_id_" as usize, 10)) {
      let axis = (cp as u8*)[10];
      if (axis == 'x') { node.resolvedIdx = BUILTIN_THREAD_ID_X; node.resolvedType = TY_I32; return TY_I32; }
      if (axis == 'y') { node.resolvedIdx = BUILTIN_THREAD_ID_Y; node.resolvedType = TY_I32; return TY_I32; }
      if (axis == 'z') { node.resolvedIdx = BUILTIN_THREAD_ID_Z; node.resolvedType = TY_I32; return TY_I32; }
    }
    // workgroup_id_x -> -33
    if (bytesSliceEqual(cp, cl, "workgroup_id_x" as usize, 14)) {
      node.resolvedIdx = -33;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    // local_id_x -> -34
    if (bytesSliceEqual(cp, cl, "local_id_x" as usize, 10)) {
      node.resolvedIdx = -34;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    // subgroup_id -> -35
    if (bytesSliceEqual(cp, cl, "subgroup_id" as usize, 11)) {
      node.resolvedIdx = -35;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    // workgroup_barrier -> -36
    if (bytesSliceEqual(cp, cl, "workgroup_barrier" as usize, 17)) {
      node.resolvedIdx = -36;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // subgroup_reduce_add_f32 -> -37
    if (bytesSliceEqual(cp, cl, "subgroup_reduce_add_f32" as usize, 23)) {
      node.resolvedIdx = -37;
      node.resolvedType = TY_F32;
      return TY_F32;
    }
    // subgroup_shuffle_f32 -> -38
    if (bytesSliceEqual(cp, cl, "subgroup_shuffle_f32" as usize, 20)) {
      node.resolvedIdx = -38;
      node.resolvedType = TY_F32;
      return TY_F32;
    }
    // __ms_sym_ptr() -> -41, __ms_sym_count() -> -42, __ms_prop_ptr() -> -43, __ms_prop_count() -> -44
    if (bytesSliceEqual(cp, cl, "__ms_sym_ptr" as usize, 12)) {
      node.resolvedIdx = -41;
      node.resolvedType = TY_USIZE;
      return TY_USIZE;
    }
    if (bytesSliceEqual(cp, cl, "__ms_sym_count" as usize, 14)) {
      node.resolvedIdx = -42;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    if (bytesSliceEqual(cp, cl, "__ms_prop_ptr" as usize, 13)) {
      node.resolvedIdx = -43;
      node.resolvedType = TY_USIZE;
      return TY_USIZE;
    }
    if (bytesSliceEqual(cp, cl, "__ms_prop_count" as usize, 15)) {
      node.resolvedIdx = -44;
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
    // inb(port) -> -63
    if (bytesSliceEqual(cp, cl, "inb" as usize, 3)) {
      node.resolvedIdx = -63;
      node.resolvedType = TY_U8;
      return TY_U8;
    }
    // outb(port, val) -> -64
    if (bytesSliceEqual(cp, cl, "outb" as usize, 4)) {
      node.resolvedIdx = -64;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // cli() -> -65
    if (bytesSliceEqual(cp, cl, "cli" as usize, 3)) {
      node.resolvedIdx = -65;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // sti() -> -66
    if (bytesSliceEqual(cp, cl, "sti" as usize, 3)) {
      node.resolvedIdx = -66;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // hlt() -> -67
    if (bytesSliceEqual(cp, cl, "hlt" as usize, 3)) {
      node.resolvedIdx = -67;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // readCr3() -> -68
    if (bytesSliceEqual(cp, cl, "readCr3" as usize, 7)) {
      node.resolvedIdx = -68;
      node.resolvedType = TY_I64;
      return TY_I64;
    }
    // writeCr3(val) -> -69
    if (bytesSliceEqual(cp, cl, "writeCr3" as usize, 8)) {
      node.resolvedIdx = -69;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // invlpg(addr) -> -70
    if (bytesSliceEqual(cp, cl, "invlpg" as usize, 6)) {
      node.resolvedIdx = -70;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // rdmsr(msr) -> -71
    if (bytesSliceEqual(cp, cl, "rdmsr" as usize, 5)) {
      node.resolvedIdx = -71;
      node.resolvedType = TY_I64;
      return TY_I64;
    }
    // wrmsr(msr, val) -> -72
    if (bytesSliceEqual(cp, cl, "wrmsr" as usize, 5)) {
      node.resolvedIdx = -72;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // rdtsc() -> -73
    if (bytesSliceEqual(cp, cl, "rdtsc" as usize, 5)) {
      node.resolvedIdx = -73;
      node.resolvedType = TY_I64;
      return TY_I64;
    }
    // lidt(ptr) -> -74
    if (bytesSliceEqual(cp, cl, "lidt" as usize, 4)) {
      node.resolvedIdx = -74;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // lgdt(ptr) -> -75
    if (bytesSliceEqual(cp, cl, "lgdt" as usize, 4)) {
      node.resolvedIdx = -75;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // setBasepri(prio) -> -77
    if (bytesSliceEqual(cp, cl, "setBasepri" as usize, 10)) {
      node.resolvedIdx = -77;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // intTrigger(vec) -> -78
    if (bytesSliceEqual(cp, cl, "intTrigger" as usize, 10)) {
      node.resolvedIdx = -78;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // ltr(sel) -> -79
    if (bytesSliceEqual(cp, cl, "ltr" as usize, 3)) {
      node.resolvedIdx = -79;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // inl(port) -> -80
    if (bytesSliceEqual(cp, cl, "inl" as usize, 3)) {
      node.resolvedIdx = -80;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    // outl(port, val) -> -81
    if (bytesSliceEqual(cp, cl, "outl" as usize, 4)) {
      node.resolvedIdx = -81;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // readCr2() -> -82
    if (bytesSliceEqual(cp, cl, "readCr2" as usize, 7)) {
      node.resolvedIdx = -82;
      node.resolvedType = TY_I64;
      return TY_I64;
    }
    // inw(port) -> -83
    if (bytesSliceEqual(cp, cl, "inw" as usize, 3)) {
      node.resolvedIdx = -83;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    // outw(port, val) -> -84
    if (bytesSliceEqual(cp, cl, "outw" as usize, 4)) {
      node.resolvedIdx = -84;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }
    // syscall(nr, ...) -> -85
    if (bytesSliceEqual(cp, cl, "syscall" as usize, 7)) {
      node.resolvedIdx = -85;
      node.resolvedType = TY_I64;
      return TY_I64;
    }
    // targetMode() -> -86
    if (bytesSliceEqual(cp, cl, "targetMode" as usize, 10)) {
      node.resolvedIdx = -86;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    // callPtr(fnPtr, a0..a5) -> -87
    if (bytesSliceEqual(cp, cl, "callPtr" as usize, 7)) {
      node.resolvedIdx = -87;
      node.resolvedType = TY_I64;
      return TY_I64;
    }
    // embedBytes("path") -> -88
    if (bytesSliceEqual(cp, cl, "embedBytes" as usize, 10)) {
      node.resolvedIdx = -88;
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
    return -1;
  }

}

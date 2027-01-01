// SPDX-License-Identifier: AGPL-3.0-or-later
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { alloc, scratchAllocPool } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import { targetPtrSize } from "../emit/config";
import { AstNode, NodeKind } from "./ast";
import { parseUnitExpr } from "./units";

import {
  arrayElemType,
  arrayLen,
  fnTypeParamAt,
  fnTypeParamCount,
  fnTypeRetType,
  FunctionInfo,
  GlobalInfo,
  internArrayType,
  internFnType,
  isArrayType,
  isFamType,
  famElemType,
  makeFamType,
  isFnType,
  isNewtypeId,
  isNullableType,
  isPtrType,
  isReadonlyPtr,
  isStructId,
  isTypedPtr,
  isUnitType,
  LocalInfo,
  makeNullableType,
  makePtrType,
  makeReadonlyPtrType,
  makeUnitType,
  NewtypeInfo,
  ptrElemType,
  StructInfo,
  TY_BF16,
  TY_BOOL,
  TY_F16,
  TY_F32,
  TY_I128,
  TY_U128,
  TY_F64,
  TY_I16,
  TY_I32,
  TY_I64,
  TY_I8,
  TY_NEVER,
  TY_NEWTYPE_BASE,
  TY_NULL,
  TY_PTR_I32,
  TY_PTR_U8,
  TY_STR,
  TY_STRUCT_BASE,
  TY_U16,
  TY_U32,
  TY_U64,
  TY_U8,
  TY_USIZE,
  TY_V128,
  TY_F32X4,
  TY_F64X2,
  TY_I32X4,
  TY_VOID,
  TY_ERROR,
  unitBaseType,
  unitDim,
  unwrapNullable,
} from "./types";

export function fnvHash256(namePtr: usize, nameLen: i32): i32 {
  let h = -2128831035; // 0x811c9dc5
  let i = 0;
  while (i < nameLen) {
    unsafe { h = (h ^ ((namePtr as u8*)[i] as i32)) * 16777619; }
    i += 1;
  }
  return h & 255;
}

export function typeByteSize(ty: i32): i32 {
  if (isNullableType(ty)) return typeByteSize(unwrapNullable(ty));
  if (isUnitType(ty)) return typeByteSize(unitBaseType(ty));
  if (isArrayType(ty)) return typeByteSize(arrayElemType(ty)) * arrayLen(ty);
  if (ty == TY_USIZE || ty == TY_STR || isPtrType(ty) || isFnType(ty) || isStructId(ty)) {
    return targetPtrSize();
  }
  switch (ty) {
    case TY_U8:
    case TY_I8: return 1;
    case TY_U16:
    case TY_I16:
    case TY_F16:
    case TY_BF16: return 2;
    case TY_F64:
    case TY_I64:
    case TY_U64: return 8;
    case TY_V128:
    case TY_F32X4:
    case TY_F64X2:
    case TY_I32X4:
    case TY_I128:
    case TY_U128: return 16;
    case TY_VOID:
    case TY_NEVER: return 0;
    default: return 4;
  }
}

export class NarrowPathEntry {
  keyPtr: usize;
  keyLen: i32;
  depth: i32;
  active: i32;
  next: usize;
}

export class CheckContext {
  firstStruct: usize;
  structCount: i32;
  firstFn: usize;
  importCount: i32;
  defFnCount: i32;
  firstGlobal: usize;
  globalCount: i32;
  // String literal data segment
  firstStr: usize;
  lastStr: usize;
  dataLen: i32;
  // Symbolic block flag
  inSymBlock: bool;
  inAssignLhs: bool;
  symBlockCount: i32;
  writeEmitMeta: bool;
  // Per-function state
  firstLocal: usize;
  firstNarrowPath: usize;
  localCount: i32;
  localTypesPtr: usize;
  localTypesCap: i32;
  scopeDepth: i32;
  curRetType: i32;
  isSsa: bool;
  firstLabel: usize;
  labelCount: i32;
  curBlock: i32;
  domPtr: usize;
  domWords: i32;
  inNoUnsafe: bool;
  firstNewtype: usize;
  inferRet: bool;
  inferredRetType: i32;
  newtypeCount: i32;
  structBuckets: usize;
  fnBuckets: usize;
  globalBuckets: usize;
  newtypeBuckets: usize;
  structByIdPtr: usize;
  structByIdCap: i32;
  structByIdIndexed: i32;
  newtypeByIdPtr: usize;
  newtypeByIdCap: i32;
  newtypeByIdIndexed: i32;
  argTypesTop: i32;
  argTypesCap: i32;
  argTypesPtr: usize;
  loopDepth: i32;
  curOwnerStructId: i32;
  inConstructor: bool;
  refTempCounter: i32;
  constEvalOk: bool;
  usePool1: bool;

  constructor() {
    this.firstNarrowPath = 0;
    this.curOwnerStructId = -1;
    this.inConstructor = false;
    this.refTempCounter = 0;
    this.constEvalOk = false;
    this.usePool1 = false;
    this.inSymBlock = false;
    this.inAssignLhs = false;
    this.isSsa = false;
    this.inNoUnsafe = false;
    this.inferRet = false;
    this.structBuckets = alloc(256 * 8);
    this.fnBuckets = alloc(256 * 8);
    this.globalBuckets = alloc(256 * 8);
    this.newtypeBuckets = alloc(256 * 8);
    this.structByIdPtr = 0;
    this.structByIdCap = 0;
    this.structByIdIndexed = -1;
    this.newtypeByIdPtr = 0;
    this.newtypeByIdCap = 0;
    this.newtypeByIdIndexed = -1;
    this.argTypesCap = 256;
    this.argTypesPtr = alloc(1024);
    this.argTypesTop = 0;
  }

  unwrapNewtypeOnce(ty: i32): i32 {
    if (!isNewtypeId(ty)) return ty;
    let id = ty - TY_NEWTYPE_BASE;
    let cur = this.findNewtypeById(id);
    if (cur != 0) {
      unsafe { let nt = (cur as NewtypeInfo);
      let tn = nt.typeNode;
      if (nt.baseType == 0 && tn != null) {
        nt.baseType = -1;
        let bt = this.resolveTypeNode(tn);
        nt.baseType = bt if bt != 0 else TY_I32;
      }
      return nt.baseType if nt.baseType > 0 else TY_I32; }
    }
    return TY_I32;
  }

  unwrapNewtype(ty: i32): i32 {
    let cur = ty;
    let depth = 0;
    while (isNewtypeId(cur) && depth < 16) {
      let next = this.unwrapNewtypeOnce(cur);
      if (next == cur) break;
      cur = next;
      depth += 1;
    }
    return cur;
  }

  unwrapPhysicalType(ty: i32): i32 {
    if (ty == TY_NULL) return TY_USIZE;
    if (isNullableType(ty)) return this.unwrapPhysicalType(unwrapNullable(ty));
    if (isUnitType(ty)) return unitBaseType(ty);
    let u = this.unwrapNewtype(ty);
    if (u == TY_NULL) return TY_USIZE;
    if (isNullableType(u)) return this.unwrapPhysicalType(unwrapNullable(u));
    if (isUnitType(u)) return unitBaseType(u);
    if (isFnType(u)) return TY_USIZE;
    if (isArrayType(u)) {
      return internArrayType(this.unwrapPhysicalType(arrayElemType(u)), arrayLen(u));
    }
    if (isFamType(u)) {
      return makeFamType(this.unwrapPhysicalType(famElemType(u)));
    }
    if (isTypedPtr(u)) {
      let elem = ptrElemType(u);
      if (isReadonlyPtr(u)) return makeReadonlyPtrType(this.unwrapPhysicalType(elem));
      return makePtrType(this.unwrapPhysicalType(elem));
    }
    return u;
  }

  isSubclassOf(childId: i32, parentId: i32): bool {
    if (childId < 0 || parentId < 0) return false;
    if (childId == parentId) return true;
    let curId = childId;
    let steps = 0;
    while (curId >= 0 && steps < 32) {
      let stPtr = this.findStructById(curId);
      if (stPtr == 0) return false;
      unsafe { let baseId = (stPtr as StructInfo).baseStructId;
      if (baseId < 0) return false;
      if (baseId == parentId) return true;
      curId = baseId; }
      steps += 1;
    }
    return false;
  }

  isCompatibleType(expected: i32, actual: i32): bool {
    if (expected == actual || expected == TY_ERROR || actual == TY_ERROR) return true;
    if (actual == TY_NEVER) return true;
    if (expected == TY_NEVER) return false;
    if (actual == TY_NULL) {
      if (isNewtypeId(expected)) return this.isCompatibleType(this.unwrapNewtype(expected), TY_NULL);
      return isNullableType(expected) || expected == TY_USIZE || isTypedPtr(expected);
    }
    if (expected == TY_NULL) return false;
    if (isNullableType(expected) && isNullableType(actual)) {
      return this.isCompatibleType(unwrapNullable(expected), unwrapNullable(actual));
    }
    if (isNullableType(expected)) {
      return this.isCompatibleType(unwrapNullable(expected), actual);
    }
    if (isNullableType(actual)) {
      return false;
    }
    // Nominal newtype checks: distinct newtypes are incompatible, while a newtype is compatible with its own baseType
    if (isNewtypeId(expected) && isNewtypeId(actual)) {
      if (this.unwrapNewtypeOnce(expected) == actual || this.unwrapNewtypeOnce(actual) == expected) return true;
      return false;
    }
    if (isNewtypeId(expected)) return this.isCompatibleType(this.unwrapNewtype(expected), actual);
    if (isNewtypeId(actual)) return this.isCompatibleType(expected, this.unwrapNewtype(actual));
    // Dimensional unit types: must match base type and packed SI dimension exactly
    if (isUnitType(expected) || isUnitType(actual)) {
      if (isUnitType(expected) && isUnitType(actual)) {
        return unitBaseType(expected) == unitBaseType(actual) && unitDim(expected) == unitDim(actual);
      }
      return false;
    }
    // String type: compatible with u8*, readonly u8*, and usize, incompatible with integers/bools
    if (
      (expected == TY_STR && (actual == TY_PTR_U8 || actual == TY_USIZE || (isReadonlyPtr(actual) && ptrElemType(actual) == TY_U8))) ||
      ((expected == TY_PTR_U8 || expected == TY_USIZE || (isReadonlyPtr(expected) && ptrElemType(expected) == TY_U8)) && actual == TY_STR)
    ) return true;
    if (expected == TY_STR || actual == TY_STR) return false;
    // Disallow bool <-> integers/pointers
    if ((expected == TY_BOOL) != (actual == TY_BOOL)) return false;
    // First-class function types: structural parameter & return compatibility
    if (isFnType(expected) || isFnType(actual)) {
      if (isFnType(expected) && isFnType(actual)) {
        let epc = fnTypeParamCount(expected);
        if (epc != fnTypeParamCount(actual)) return false;
        let pi = 0;
        while (pi < epc) {
          let ep = fnTypeParamAt(expected, pi);
          let ap = fnTypeParamAt(actual, pi);
          if (!this.isCompatibleType(ap, ep) || !this.isCompatibleType(ep, ap)) {
            if (!(isStructId(ep) && isStructId(ap) && this.isSubclassOf(ep - TY_STRUCT_BASE, ap - TY_STRUCT_BASE))) {
              return false;
            }
          }
          pi += 1;
        }
        let er = fnTypeRetType(expected);
        let ar = fnTypeRetType(actual);
        if (ar == TY_NEVER) return true;
        if (er == TY_VOID) return ar == TY_VOID;
        if (ar == TY_VOID) return false;
        return this.isCompatibleType(er, ar);
      }
      if (expected == TY_USIZE && isFnType(actual)) return true;
      return false;
    }
    // Inline fixed-size array types and flexible array members
    if (isFamType(actual)) {
      if (expected == TY_USIZE || (isTypedPtr(expected) && this.isCompatibleType(ptrElemType(expected), famElemType(actual)))) {
        return true;
      }
      if (isFamType(expected)) return this.isCompatibleType(famElemType(expected), famElemType(actual));
      return false;
    }
    if (isArrayType(expected) || isArrayType(actual)) {
      if (isArrayType(expected) && isArrayType(actual)) {
        return arrayLen(expected) == arrayLen(actual) && this.isCompatibleType(arrayElemType(expected), arrayElemType(actual));
      }
      if (isArrayType(actual) && (expected == TY_USIZE || (isTypedPtr(expected) && this.isCompatibleType(ptrElemType(expected), arrayElemType(actual))))) {
        return true;
      }
      return false;
    }
    // Allow usize <-> typed T*, and Struct* <-> Struct for the same struct; enforce readonly pointer qualifier
    if (isTypedPtr(expected) && !isReadonlyPtr(expected) && isReadonlyPtr(actual)) return false;
    if (isReadonlyPtr(expected) && isTypedPtr(actual)) {
      let ee = ptrElemType(expected);
      let ae = ptrElemType(actual);
      if (ee == ae) return true;
      return this.isCompatibleType(ee, ae);
    }
    if ((expected == TY_USIZE && isTypedPtr(actual)) || (isTypedPtr(expected) && actual == TY_USIZE)) return true;
    if (isTypedPtr(expected) && isStructId(actual) && ptrElemType(expected) == actual) return true;
    if (isStructId(expected) && isTypedPtr(actual) && ptrElemType(actual) == expected) return true;
    if ((isTypedPtr(expected) && !isPtrType(actual)) || (!isPtrType(expected) && isTypedPtr(actual))) return false;
    // Zero-cost subclass upcasting
    if (isStructId(expected) && isStructId(actual) && this.isSubclassOf(actual - TY_STRUCT_BASE, expected - TY_STRUCT_BASE)) return true;
    // i32 / u8 / u32 / usize are 32-bit integer-compatible in Stage-0
    let expInt = expected == TY_I32 || expected == TY_U8 || expected == TY_I8 || expected == TY_I16 || expected == TY_U16 || expected == TY_U32 || expected == TY_USIZE;
    let actInt = actual == TY_I32 || actual == TY_U8 || actual == TY_I8 || actual == TY_I16 || actual == TY_U16 || actual == TY_U32 || actual == TY_USIZE;
    if (expInt && actInt) return true;
    // Allow i32/u32/i64/u64 conversions
    if ((expected == TY_I64 || expected == TY_U64) && (actual == TY_I32 || actual == TY_U32 || actual == TY_I64 || actual == TY_U64)) return true;
    if ((expected == TY_I128 || expected == TY_U128) && (actual == TY_I32 || actual == TY_U32 || actual == TY_I64 || actual == TY_U64 || actual == TY_I128 || actual == TY_U128)) return true;
    if (expected == TY_F64 && actual == TY_F32) return true;
    if ((expected == TY_F32 || expected == TY_F64) && (actual == TY_F16 || actual == TY_BF16)) return true;
    // Allow struct/class pointer widening to usize in low-level & managed code;
    // forbid implicit i32/usize -> Class/Struct coercion (require explicit `as` cast).
    if (expected == TY_USIZE && isStructId(actual)) return true;
    return false;
  }

  findNewtypeById(id: i32): usize {
    if (id < 0) return 0;
    let cnt = this.newtypeCount;
    if (this.newtypeByIdIndexed != cnt) {
      if (cnt + 1 > this.newtypeByIdCap) {
        let nc = 64;
        while (nc < cnt + 1) nc = nc * 2;
        this.newtypeByIdPtr = alloc((nc * 8) as usize);
        this.newtypeByIdCap = nc;
      }
      unsafe {
        let arr = this.newtypeByIdPtr as usize*;
        for (let z = 0; z < this.newtypeByIdCap; z += 1) arr[z] = 0;
        let cur = this.firstNewtype;
        while (cur != 0) {
          let nt = (cur as NewtypeInfo);
          if (nt.id >= 0 && nt.id < this.newtypeByIdCap && arr[nt.id] == 0) {
            arr[nt.id] = cur;
          }
          cur = nt.next;
        }
      }
      this.newtypeByIdIndexed = cnt;
    }
    if (id < this.newtypeByIdCap) {
      unsafe { return (this.newtypeByIdPtr as usize*)[id]; }
    }
    return 0;
  }

  findNewtype(namePtr: usize, nameLen: i32): usize {
    if (this.newtypeBuckets != 0) {
      let bIdx = fnvHash256(namePtr, nameLen);
      unsafe { let cur = (this.newtypeBuckets as usize*)[bIdx];
      while (cur != 0) {
        let nt = (cur as NewtypeInfo);
        if (bytesSliceEqual(nt.namePtr, nt.nameLen, namePtr, nameLen)) return cur;
        cur = nt.hashNext;
      } }
      return 0;
    }
    let cur = this.firstNewtype;
    while (cur != 0) {
      unsafe { let nt = (cur as NewtypeInfo);
      if (bytesSliceEqual(nt.namePtr, nt.nameLen, namePtr, nameLen)) return cur;
      cur = nt.next; }
    }
    return 0;
  }

  findStruct(namePtr: usize, nameLen: i32): usize {
    if (this.structBuckets != 0) {
      let bIdx = fnvHash256(namePtr, nameLen);
      unsafe { let cur = (this.structBuckets as usize*)[bIdx];
      while (cur != 0) {
        let st = (cur as StructInfo);
        if (bytesSliceEqual(st.namePtr, st.nameLen, namePtr, nameLen)) return cur;
        cur = st.hashNext;
      } }
      return 0;
    }
    let cur = this.firstStruct;
    while (cur != 0) {
      unsafe { let st = (cur as StructInfo);
      if (bytesSliceEqual(st.namePtr, st.nameLen, namePtr, nameLen)) return cur;
      cur = st.next; }
    }
    return 0;
  }

  findStructById(id: i32): usize {
    if (id < 0) return 0;
    let cnt = this.structCount;
    if (this.structByIdIndexed != cnt) {
      if (cnt + 1 > this.structByIdCap) {
        let nc = 128;
        while (nc < cnt + 1) nc = nc * 2;
        this.structByIdPtr = alloc((nc * 8) as usize);
        this.structByIdCap = nc;
      }
      unsafe {
        let arr = this.structByIdPtr as usize*;
        for (let z = 0; z < this.structByIdCap; z += 1) arr[z] = 0;
        let cur = this.firstStruct;
        while (cur != 0) {
          let st = (cur as StructInfo);
          if (st.id >= 0 && st.id < this.structByIdCap && arr[st.id] == 0) {
            arr[st.id] = cur;
          }
          cur = st.next;
        }
      }
      this.structByIdIndexed = cnt;
    }
    if (id < this.structByIdCap) {
      unsafe { return (this.structByIdPtr as usize*)[id]; }
    }
    return 0;
  }

  findFunction(namePtr: usize, nameLen: i32): usize {
    if (this.fnBuckets != 0) {
      let bIdx = fnvHash256(namePtr, nameLen);
      unsafe { let cur = (this.fnBuckets as usize*)[bIdx];
      while (cur != 0) {
        let f = (cur as FunctionInfo);
        if (bytesSliceEqual(f.namePtr, f.nameLen, namePtr, nameLen)) return cur;
        cur = f.hashNext;
      } }
      return 0;
    }
    let cur = this.firstFn;
    while (cur != 0) {
      unsafe { let f = (cur as FunctionInfo);
      if (bytesSliceEqual(f.namePtr, f.nameLen, namePtr, nameLen)) return cur;
      cur = f.next; }
    }
    return 0;
  }

  findGlobal(namePtr: usize, nameLen: i32): usize {
    if (this.globalBuckets != 0) {
      let bIdx = fnvHash256(namePtr, nameLen);
      unsafe { let cur = (this.globalBuckets as usize*)[bIdx];
      while (cur != 0) {
        let g = (cur as GlobalInfo);
        if (bytesSliceEqual(g.namePtr, g.nameLen, namePtr, nameLen)) return cur;
        cur = g.hashNext;
      } }
      return 0;
    }
    let cur = this.firstGlobal;
    while (cur != 0) {
      unsafe { let g = (cur as GlobalInfo);
      if (bytesSliceEqual(g.namePtr, g.nameLen, namePtr, nameLen)) return cur;
      cur = g.next; }
    }
    return 0;
  }

  findLocal(namePtr: usize, nameLen: i32): usize {
    let cur = this.firstLocal;
    if (cur == 0) return 0;
    unsafe {
      let b0: u8 = (namePtr as u8*)[0] if (nameLen > 0 && namePtr != 0) else 0u8;
      while (cur != 0) {
        let l = (cur as LocalInfo);
        if (
          l.nameLen == nameLen &&
          (nameLen <= 0 || (l.namePtr as u8*)[0] == b0) &&
          bytesSliceEqual(l.namePtr, nameLen, namePtr, nameLen)
        ) {
          return cur;
        }
        cur = l.next;
      }
    }
    return 0;
  }

  findLocalByIdx(idx: i32): usize {
    let cur = this.firstLocal;
    while (cur != 0) {
      unsafe { let l = (cur as LocalInfo);
      if (l.localIdx == idx) return cur;
      cur = l.next; }
    }
    return 0;
  }

  resolveTypeNode(tyNode: AstNode?): i32 {
    if (tyNode == null) return TY_VOID;
    let node = tyNode;
    let p = node.namePtr;
    let l = node.nameLen;
    let fc = node.firstChild;
    switch (l) {
      case 2: {
        if (bytesSliceEqual(p, 2, "i8" as usize, 2)) return TY_I8;
        if (bytesSliceEqual(p, 2, "u8" as usize, 2)) return TY_U8;
        if (bytesSliceEqual(p, 2, "Fn" as usize, 2)) {
          let pc = 0;
          let a = fc;
          while (a != null) {
            pc += 1;
            a = a.next;
          }
          let ptPtr = alloc((pc * 4) as usize) if pc > 0 else 0;
          let pi = 0;
          a = fc;
          while (a != null) {
            unsafe { (ptPtr as i32*)[pi] = this.resolveTypeNode(a); }
            pi += 1;
            a = a.next;
          }
          let rn = node.right;
          let rTy = this.resolveTypeNode(rn) if rn != null else TY_VOID;
          return internFnType(ptPtr, pc, rTy);
        }
        break;
      }
      case 3: {
        if (node.kind == NodeKind.TypeNamed && fc != null && bytesSliceEqual(p, 3, "opt" as usize, 3)) {
          return makeNullableType(this.resolveTypeNode(fc));
        }
        if (bytesSliceEqual(p, 3, "i32" as usize, 3)) return TY_I32;
        if (bytesSliceEqual(p, 3, "u32" as usize, 3)) return TY_U32;
        if (bytesSliceEqual(p, 3, "i64" as usize, 3)) return TY_I64;
        if (bytesSliceEqual(p, 3, "u64" as usize, 3)) return TY_U64;
        if (bytesSliceEqual(p, 3, "i16" as usize, 3)) return TY_I16;
        if (bytesSliceEqual(p, 3, "u16" as usize, 3)) return TY_U16;
        if (bytesSliceEqual(p, 3, "f16" as usize, 3)) return TY_F16;
        if (bytesSliceEqual(p, 3, "f32" as usize, 3)) {
          if (fc != null) {
            let dim = parseUnitExpr(fc.namePtr, fc.nameLen);
            if (dim < 0) {
              checkErrorCode(fc, CheckError.UnknownType, 0, 0);
              return TY_F32;
            }
            return makeUnitType(TY_F32, dim);
          }
          return TY_F32;
        }
        if (bytesSliceEqual(p, 3, "f64" as usize, 3)) {
          if (fc != null) {
            let dim = parseUnitExpr(fc.namePtr, fc.nameLen);
            if (dim < 0) {
              checkErrorCode(fc, CheckError.UnknownType, 0, 0);
              return TY_F64;
            }
            return makeUnitType(TY_F64, dim);
          }
          return TY_F64;
        }
        if (bytesSliceEqual(p, 3, "ptr" as usize, 3)) {
          if (fc != null) {
            let inner = this.resolveTypeNode(fc);
            return makePtrType(inner);
          }
          return TY_PTR_I32;
        }
        if (bytesSliceEqual(p, 3, "fam" as usize, 3)) {
          if (fc != null) {
            let elem = this.resolveTypeNode(fc);
            return makeFamType(elem);
          }
          return makeFamType(TY_U8);
        }
        break;
      }
      case 4: {
        if (bytesSliceEqual(p, 4, "void" as usize, 4)) return TY_VOID;
        if (bytesSliceEqual(p, 4, "bool" as usize, 4)) return TY_BOOL;
        if (bytesSliceEqual(p, 4, "v128" as usize, 4)) return TY_V128;
        if (bytesSliceEqual(p, 4, "i128" as usize, 4)) return TY_I128;
        if (bytesSliceEqual(p, 4, "u128" as usize, 4)) return TY_U128;
        if (bytesSliceEqual(p, 4, "bf16" as usize, 4)) return TY_BF16;
        break;
      }
      case 5: {
        if (bytesSliceEqual(p, 5, "usize" as usize, 5)) return TY_USIZE;
        if (bytesSliceEqual(p, 5, "isize" as usize, 5)) return TY_I32;
        if (bytesSliceEqual(p, 5, "never" as usize, 5)) return TY_NEVER;
        if (bytesSliceEqual(p, 5, "Slice" as usize, 5)) return TY_USIZE;
        if (bytesSliceEqual(p, 5, "f32x4" as usize, 5)) return TY_F32X4;
        if (bytesSliceEqual(p, 5, "f64x2" as usize, 5)) return TY_F64X2;
        if (bytesSliceEqual(p, 5, "i32x4" as usize, 5)) return TY_I32X4;
        break;
      }
      case 6: {
        if (bytesSliceEqual(p, 6, "VaList" as usize, 6)) return TY_PTR_U8;
        if (bytesSliceEqual(p, 6, "ro_ptr" as usize, 6)) {
          if (fc != null) {
            let inner = this.resolveTypeNode(fc);
            return makeReadonlyPtrType(inner);
          }
          return makeReadonlyPtrType(TY_I32);
        }
        break;
      }
      case 7: {
        if (fc != null && bytesSliceEqual(p, 7, "__array" as usize, 7)) {
          let elemTy = this.resolveTypeNode(fc);
          let rn = node.right;
          let aLen = rn.intVal if (rn != null && rn.kind == NodeKind.Int) else 0;
          return internArrayType(elemTy, aLen);
        }
        break;
      }
      default:
        break;
    }

    let ntPtr = this.findNewtype(p, l);
    if (ntPtr != 0) {
      unsafe { let nt = (ntPtr as NewtypeInfo);
      let tn = nt.typeNode;
      if (nt.baseType == 0 && tn != null) {
        nt.baseType = -1;
        let bt = this.resolveTypeNode(tn);
        nt.baseType = bt if (bt != 0 && bt != -1) else TY_ERROR;
      }
      if (nt.isAlias != 0 && nt.predicate == null && nt.unitLen == 0) {
        return nt.baseType if nt.baseType != -1 else TY_ERROR;
      }
      return TY_NEWTYPE_BASE + nt.id; }
    }

    let stPtr = this.findStruct(p, l);
    if (stPtr != 0) {
      unsafe { return TY_STRUCT_BASE + (stPtr as StructInfo).id; }
    }
    checkErrorCode(node, CheckError.UnknownType, 0, 0);
    return TY_ERROR;
  }

  pushArgType(ty: i32): void {
    let idx = this.argTypesTop;
    this.argTypesTop += 1;
    if (idx >= this.argTypesCap) {
      let newCap = this.argTypesCap * 2 if this.argTypesCap > 0 else 256;
      while (newCap <= idx) newCap = newCap * 2;
      let newPtr = alloc(newCap * 4);
      let ci = 0;
      while (ci < this.argTypesCap) {
        unsafe { (newPtr as i32*)[ci ] = (this.argTypesPtr as i32*)[ci ]; }
        ci += 1;
      }
      this.argTypesPtr = newPtr;
      this.argTypesCap = newCap;
    }
    unsafe { (this.argTypesPtr as i32*)[idx ] = ty; }
  }

  addLocal(namePtr: usize, nameLen: i32, typeId: i32, defBlock: i32): i32 {
    let idx = this.localCount;
    this.localCount += 1;
    if (this.localTypesPtr != 0) {
      if (idx >= this.localTypesCap) {
        let newCap = this.localTypesCap * 2 if this.localTypesCap > 0 else 256;
        while (newCap <= idx) newCap = newCap * 2;
        let newPtr = alloc(newCap * 4);
        let ci = 0;
        while (ci < this.localTypesCap) {
          unsafe { (newPtr as i32*)[ci ] = (this.localTypesPtr as i32*)[ci ]; }
          ci += 1;
        }
        this.localTypesPtr = newPtr;
        this.localTypesCap = newCap;
      }
      unsafe { (this.localTypesPtr as i32*)[idx ] = this.unwrapPhysicalType(typeId); }
    }
    let lPtr = scratchAllocPool(1, sizeof(LocalInfo)) if this.usePool1 else alloc(sizeof(LocalInfo));
    unsafe { let l = (lPtr as LocalInfo);
    l.namePtr = namePtr;
    l.nameLen = nameLen;
    l.typeId = typeId;
    l.localIdx = idx;
    l.depth = this.scopeDepth;
    l.defBlock = defBlock;
    l.initialized = 1;
    l.consumed = 0;
    l.viewOwnerIdx = -1;
    l.knownElemCount = -1;
    // Prepend so inner scopes shadow outer scopes
    l.next = this.firstLocal; }
    this.firstLocal = lPtr;
    return idx;
  }

  findOriginalLocalType(localIdx: i32): i32 {
    let cur = this.firstLocal;
    let origTy = TY_ERROR;
    while (cur != 0) {
      unsafe { let l = (cur as LocalInfo);
      if (l.localIdx == localIdx) origTy = l.typeId;
      cur = l.next; }
    }
    return origTy;
  }

  pushNarrowedLocal(namePtr: usize, nameLen: i32): void {
    let origPtr = this.findLocal(namePtr, nameLen);
    if (origPtr == 0) return;
    unsafe { let orig = (origPtr as LocalInfo);
    if (!isNullableType(orig.typeId)) return;
    let lPtr = scratchAllocPool(1, sizeof(LocalInfo)) if this.usePool1 else alloc(sizeof(LocalInfo));
    let l = (lPtr as LocalInfo);
    l.namePtr = orig.namePtr;
    l.nameLen = orig.nameLen;
    l.typeId = unwrapNullable(orig.typeId);
    l.localIdx = orig.localIdx;
    l.depth = this.scopeDepth;
    l.defBlock = orig.defBlock;
    l.initialized = orig.initialized;
    l.consumed = orig.consumed;
    l.viewOwnerIdx = orig.viewOwnerIdx;
    l.isConst = orig.isConst;
    l.isMutated = orig.isMutated;
    l.isUserLet = 0;
    l.knownElemCount = orig.knownElemCount;
    l.next = this.firstLocal;
    this.firstLocal = lPtr; }
  }

  pushNarrowedPath(key: String): void {
    if (key.len <= 0) return;
    let kLen = key.len as i32;
    let kBuf = scratchAllocPool(1, kLen as usize) if this.usePool1 else alloc(kLen as usize);
    copyBytes(kBuf, key.data as usize, kLen as usize);
    let ePtr = scratchAllocPool(1, sizeof(NarrowPathEntry)) if this.usePool1 else alloc(sizeof(NarrowPathEntry));
    unsafe { let e = (ePtr as NarrowPathEntry);
    e.keyPtr = kBuf;
    e.keyLen = kLen;
    e.depth = this.scopeDepth;
    e.active = 1;
    e.next = this.firstNarrowPath; }
    this.firstNarrowPath = ePtr;
  }

  isNarrowedPath(key: String): bool {
    let kLen = key.len as i32;
    if (kLen <= 0) return false;
    let kPtr = key.data as usize;
    let cur = this.firstNarrowPath;
    while (cur != 0) {
      unsafe { let e = (cur as NarrowPathEntry);
      if (e.active != 0 && e.keyLen == kLen && bytesSliceEqual(e.keyPtr, kLen as usize, kPtr, kLen as usize)) {
        return true;
      }
      cur = e.next; }
    }
    return false;
  }

  invalidateNarrowedPaths(prefix: String): void {
    let pLen = prefix.len as i32;
    if (pLen <= 0) return;
    let pPtr = prefix.data as usize;
    let cur = this.firstNarrowPath;
    while (cur != 0) {
      unsafe { let e = (cur as NarrowPathEntry);
      if (e.active != 0 && e.keyLen >= pLen) {
        if (e.keyLen == pLen) {
          if (bytesSliceEqual(e.keyPtr, pLen as usize, pPtr, pLen as usize)) {
            e.active = 0;
          }
        } else if ((e.keyPtr as u8*)[pLen] == '.' && bytesSliceEqual(e.keyPtr, pLen as usize, pPtr, pLen as usize)) {
          e.active = 0;
        }
      }
      cur = e.next; }
    }
  }

  invalidateNarrowedField(fieldPtr: usize, fieldLen: i32): void {
    if (fieldLen <= 0) return;
    let cur = this.firstNarrowPath;
    while (cur != 0) {
      unsafe { let e = (cur as NarrowPathEntry);
      if (e.active != 0 && e.keyLen > fieldLen) {
        let ep = e.keyPtr as u8*;
        let kl = e.keyLen;
        let segStart = 0;
        let i = 0;
        while (i <= kl) {
          if (i == kl || ep[i] == ('.' as u8)) {
            let segLen = i - segStart;
            if (segStart > 0 && segLen == fieldLen && bytesSliceEqual((ep + segStart) as usize, fieldLen as usize, fieldPtr, fieldLen as usize)) {
              e.active = 0;
              break;
            }
            segStart = i + 1;
          }
          i += 1;
        }
      }
      cur = e.next; }
    }
  }

  invalidateAllNarrowedPaths(): void {
    let cur = this.firstNarrowPath;
    while (cur != 0) {
      unsafe { let e = (cur as NarrowPathEntry);
      e.active = 0;
      cur = e.next; }
    }
  }

  popScopeLocals(depth: i32): void {
    while (this.firstLocal != 0) {
      unsafe { let l = (this.firstLocal as LocalInfo);
      if (l.depth < depth) break;
      this.firstLocal = l.next; }
    }
    while (this.firstNarrowPath != 0) {
      unsafe { let np = (this.firstNarrowPath as NarrowPathEntry);
      if (np.depth < depth) break;
      this.firstNarrowPath = np.next; }
    }
  }
}

// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc, host_eprint, host_exit, printI32, sliceEq } from "./arena";
import {
  AstNode,
  NK_ARRAY_LIT,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_BOOL,
  NK_BREAK,
  NK_CALL,
  NK_CAST,
  NK_CLASS,
  NK_CONTINUE,
  NK_DEFER,
  NK_ENTITY,
  NK_EXPR_STMT,
  NK_FIELD,
  NK_FLOAT,
  NK_FN,
  NK_FOR,
  NK_GLOBAL_LET,
  NK_IDENT,
  NK_IF,
  NK_IMPL,
  NK_INDEX,
  NK_INT,
  NK_IS,
  NK_JUMP,
  NK_LABEL,
  NK_LET,
  NK_MEMBER,
  NK_METACLASS,
  NK_NEWTYPE,
  NK_PARAM,
  NK_PROP,
  NK_RECORD_LIT,
  NK_RETURN,
  NK_SLICE,
  NK_SPREAD,
  NK_STR,
  NK_STRUCT,
  NK_SYM_BLOCK,
  NK_TERNARY,
  NK_TRAIT,
  NK_TYPE_NAMED,
  NK_UNARY,
  NK_WHILE,
  appendChild,
  newNode,
} from "./ast";
import { deepMergeProps } from "./elaborate";
import {
  TK_AMP,
  TK_ANDAND,
  TK_AT,
  TK_BANG,
  TK_CARET,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_NEQ,
  TK_OROR,
  TK_PERCENT,
  TK_PIPE,
  TK_PLUS,
  TK_QUESTION,
  TK_MINUS,
  TK_SHL,
  TK_SHR,
  TK_SLASH,
  TK_STAR,
  TK_TILDE,
} from "./lexer";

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
export const TY_F16: i32 = 19;
export const TY_BF16: i32 = 20;
export const TY_F8E4M3: i32 = 21;
export const TY_F8E5M2: i32 = 22;
export const TY_STRUCT_BASE: i32 = 100;

export function isLowpFloat(ty: i32): bool {
  return ty >= TY_F16 && ty <= TY_F8E5M2;
}

export function isFloatType(ty: i32): bool {
  return ty == TY_F32 || ty == TY_F64 || isLowpFloat(ty);
}

function wrapCastNode(exprPtr: usize, srcTy: i32, dstTy: i32): usize {
  let e = changetype<AstNode>(exprPtr);
  let cPtr = newNode(NK_CAST, e.line, e.col);
  let c = changetype<AstNode>(cPtr);
  c.left = exprPtr;
  c.intVal = srcTy;
  c.resolvedType = dstTy;
  return cPtr;
}
export const TY_PTR_TAG: i32 = 10000;
export const TY_NEWTYPE_BASE: i32 = 50000;
export const TY_NEWTYPE_LIMIT: i32 = 60000;

function isNewtypeId(ty: i32): bool {
  return ty >= TY_NEWTYPE_BASE && ty < TY_NEWTYPE_LIMIT;
}

function isStructId(ty: i32): bool {
  return ty >= TY_STRUCT_BASE && ty < TY_PTR_TAG;
}

function isTypedPtr(ty: i32): bool {
  return (
    ty == TY_PTR_U8 ||
    ty == TY_PTR_I32 ||
    ty == TY_PTR_F64 ||
    ty == TY_PTR_I64 ||
    ty == TY_PTR_F32 ||
    (ty >= TY_PTR_TAG && ty < TY_NEWTYPE_BASE) ||
    ty >= TY_NEWTYPE_LIMIT
  );
}

export function isPtrType(ty: i32): bool {
  return ty == TY_USIZE || isTypedPtr(ty);
}

export function ptrElemType(ty: i32): i32 {
  if (ty >= TY_STRUCT_BASE && ty < TY_PTR_TAG) return ty;
  if (ty == TY_PTR_U8) return TY_U8;
  if (ty == TY_PTR_F64) return TY_F64;
  if (ty == TY_PTR_I64) return TY_I64;
  if (ty == TY_PTR_F32) return TY_F32;
  if ((ty >= TY_PTR_TAG && ty < TY_NEWTYPE_BASE) || ty >= TY_NEWTYPE_LIMIT) return ty - TY_PTR_TAG;
  return TY_I32;
}

export function makePtrType(inner: i32): i32 {
  if (inner >= TY_STRUCT_BASE && inner < TY_PTR_TAG) return inner;
  if (inner == TY_U8) return TY_PTR_U8;
  if (inner == TY_F64) return TY_PTR_F64;
  if (inner == TY_I64) return TY_PTR_I64;
  if (inner == TY_F32) return TY_PTR_F32;
  if (inner == TY_I32) return TY_PTR_I32;
  return TY_PTR_TAG + inner;
}

export struct FieldInfo {
  namePtr: usize;
  nameLen: i32;
  typeId: i32;
  offset: i32;
  size: i32;
  next: usize;
  nominalTypeId: i32;
}

export struct StructInfo {
  id: i32;
  namePtr: usize;
  nameLen: i32;
  firstField: usize;
  size: i32;
  nodePtr: usize;
  next: usize;
  isManaged: i32;
  isMmio: i32;
  hashNext: usize;
}

export struct FnInfo {
  namePtr: usize;
  nameLen: i32;
  isExport: i32;
  isDeclare: i32;
  extPtr: usize;
  extLen: i32;
  paramCount: i32;
  retType: i32;
  wasmIdx: i32;
  nodePtr: usize;
  next: usize;
  hashNext: usize;
  paramTypesPtr: usize;
}

export struct GlobalInfo {
  namePtr: usize;
  nameLen: i32;
  typeId: i32;
  globalIdx: i32;
  nodePtr: usize;
  next: usize;
  hashNext: usize;
}

export struct LocalInfo {
  namePtr: usize;
  nameLen: i32;
  typeId: i32;
  localIdx: i32;
  depth: i32;
  defBlock: i32;
  initialized: i32;
  next: usize;
}

export struct StrEntry {
  ptr: usize;
  len: i32;
  offset: i32;
  next: usize;
}

export struct LabelInfo {
  namePtr: usize;
  nameLen: i32;
  id: i32;
  nodePtr: usize;
  next: usize;
}

export struct NewtypeInfo {
  namePtr: usize;
  nameLen: i32;
  typeNode: usize;
  baseType: i32;
  unitPtr: usize;
  unitLen: i32;
  next: usize;
  id: i32;
  hashNext: usize;
}

export struct CheckContext {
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
  inSymBlock: i32;
  symBlockCount: i32;
  // Per-function state
  firstLocal: usize;
  localCount: i32;
  localTypesPtr: usize;
  localTypesCap: i32;
  scopeDepth: i32;
  curRetType: i32;
  isSsa: i32;
  firstLabel: usize;
  labelCount: i32;
  curBlock: i32;
  domPtr: usize;
  domWords: i32;
  inNoGc: i32;
  firstNewtype: usize;
  inferRet: i32;
  inferredRetType: i32;
  newtypeCount: i32;
  structBuckets: usize;
  fnBuckets: usize;
  globalBuckets: usize;
  newtypeBuckets: usize;
  argTypesTop: i32;
  argTypesCap: i32;
  argTypesPtr: usize;
  loopDepth: i32;
}

@unsafe
function chkMatchLit(ptr: usize, len: i32, c0: i32, c1: i32, c2: i32, c3: i32, c4: i32, c5: i32, c6: i32, c7: i32, c8: i32, c9: i32, targetLen: i32): bool {
  if (len != targetLen) return false;
  if (targetLen > 0 && load<u8>(ptr) != (c0 as u8)) return false;
  if (targetLen > 1 && load<u8>(ptr + 1) != (c1 as u8)) return false;
  if (targetLen > 2 && load<u8>(ptr + 2) != (c2 as u8)) return false;
  if (targetLen > 3 && load<u8>(ptr + 3) != (c3 as u8)) return false;
  if (targetLen > 4 && load<u8>(ptr + 4) != (c4 as u8)) return false;
  if (targetLen > 5 && load<u8>(ptr + 5) != (c5 as u8)) return false;
  if (targetLen > 6 && load<u8>(ptr + 6) != (c6 as u8)) return false;
  if (targetLen > 7 && load<u8>(ptr + 7) != (c7 as u8)) return false;
  if (targetLen > 8 && load<u8>(ptr + 8) != (c8 as u8)) return false;
  if (targetLen > 9 && load<u8>(ptr + 9) != (c9 as u8)) return false;
  return true;
}

let gErrCount: i32 = 0;
let gAccumulateErrors: i32 = 0;
let gTargetPtrSize: i32 = 8;

@unsafe
export function checkerSetPtrSize(bytes: i32): void {
  if (bytes == 4 || bytes == 8) gTargetPtrSize = bytes;
}

export function checkerGetPtrSize(): i32 {
  return gTargetPtrSize;
}

export function checkErrorCount(): i32 {
  return gErrCount;
}

@unsafe
function eprintI32(v: i32): void {
  let buf = alloc(16);
  if (v == 0) {
    store<u8>(buf, 48);
    host_eprint(buf, 1);
    return;
  }
  let pos = 15;
  let neg = false;
  if (v < 0) { neg = true; v = -v; }
  while (v > 0 && pos >= 0) {
    store<u8>(buf + (pos as usize), (48 + (v % 10)) as u8);
    v = v / 10;
    pos -= 1;
  }
  if (neg && pos >= 0) {
    store<u8>(buf + (pos as usize), 45);
    pos -= 1;
  }
  let start = pos + 1;
  host_eprint(buf + (start as usize), 16 - start);
}

export const CERR_UNKNOWN: i32 = 0;
export const CERR_UNKNOWN_TYPE: i32 = 1;
export const CERR_UNDEFINED_IDENT: i32 = 2;
export const CERR_UNDEFINED_FN: i32 = 3;
export const CERR_ARG_TYPE_MISMATCH: i32 = 4;
export const CERR_ARITY_MISMATCH: i32 = 5;
export const CERR_TYPE_MISMATCH: i32 = 6;
export const CERR_RETURN_MISMATCH: i32 = 7;
export const CERR_INVALID_OP: i32 = 8;
export const CERR_INVALID_ASSIGN: i32 = 9;
export const CERR_NOT_A_STRUCT: i32 = 10;
export const CERR_UNKNOWN_FIELD: i32 = 11;
export const CERR_SSA_REASSIGN: i32 = 12;
export const CERR_SSA_DOM: i32 = 13;
export const CERR_VOID_RETURN: i32 = 14;
export const CERR_MISSING_RETURN: i32 = 15;
export const CERR_UNKNOWN_LABEL: i32 = 16;
export const CERR_BRANCH_ARITY: i32 = 17;
export const CERR_REQUIRES_FAILED: i32 = 18;
export const CERR_ONTOLOGY_ERROR: i32 = 19;
export const CERR_DI_ERROR: i32 = 20;

let gDiagLocale: i32 = 0; // 0 = en, 1 = ar

@unsafe
export function setCheckDiagLocale(loc: i32): void {
  gDiagLocale = loc;
}

@unsafe
function eprintC(c0: i32, c1: i32, c2: i32, c3: i32, c4: i32, c5: i32, c6: i32, c7: i32): void {
  let b: usize = alloc(8);
  let n: i32 = 0;
  if (c0 != 0) { store<u8>(b + (n as usize), c0 as u8); n += 1; }
  if (c1 != 0) { store<u8>(b + (n as usize), c1 as u8); n += 1; }
  if (c2 != 0) { store<u8>(b + (n as usize), c2 as u8); n += 1; }
  if (c3 != 0) { store<u8>(b + (n as usize), c3 as u8); n += 1; }
  if (c4 != 0) { store<u8>(b + (n as usize), c4 as u8); n += 1; }
  if (c5 != 0) { store<u8>(b + (n as usize), c5 as u8); n += 1; }
  if (c6 != 0) { store<u8>(b + (n as usize), c6 as u8); n += 1; }
  if (c7 != 0) { store<u8>(b + (n as usize), c7 as u8); n += 1; }
  if (n > 0) host_eprint(b, n);
}

@unsafe
function eprintC1(c0: i32): void {
  let b: usize = alloc(1);
  store<u8>(b, c0 as u8);
  host_eprint(b, 1);
}

@unsafe
function eprintTypeName(ty: i32): void {
  if (ty == TY_I32) { eprintC(105, 51, 50, 0, 0, 0, 0, 0); return; } // i32
  if (ty == TY_I64) { eprintC(105, 54, 52, 0, 0, 0, 0, 0); return; } // i64
  if (ty == TY_F32) { eprintC(102, 51, 50, 0, 0, 0, 0, 0); return; } // f32
  if (ty == TY_F64) { eprintC(102, 54, 52, 0, 0, 0, 0, 0); return; } // f64
  if (ty == TY_F16) { eprintC(102, 49, 54, 0, 0, 0, 0, 0); return; } // f16
  if (ty == TY_BF16) { eprintC(98, 102, 49, 54, 0, 0, 0, 0); return; } // bf16
  if (ty == TY_F8E4M3) { eprintC(102, 56, 101, 52, 109, 51, 0, 0); return; } // f8e4m3
  if (ty == TY_F8E5M2) { eprintC(102, 56, 101, 53, 109, 50, 0, 0); return; } // f8e5m2
  if (ty == TY_U8) { eprintC(117, 56, 0, 0, 0, 0, 0, 0); return; } // u8
  if (ty == TY_U32) { eprintC(117, 51, 50, 0, 0, 0, 0, 0); return; } // u32
  if (ty == TY_BOOL) { eprintC(98, 111, 111, 108, 0, 0, 0, 0); return; } // bool
  if (ty == TY_VOID) { eprintC(118, 111, 105, 100, 0, 0, 0, 0); return; } // void
  if (ty == TY_USIZE) { eprintC(117, 115, 105, 122, 101, 0, 0, 0); return; } // usize
  if (ty == TY_STR) { eprintC(115, 116, 114, 0, 0, 0, 0, 0); return; } // str
  if (isNewtypeId(ty)) { eprintC(110, 101, 119, 116, 121, 112, 101, 0); return; } // newtype
  if (isTypedPtr(ty)) { eprintC(112, 116, 114, 60, 0, 0, 0, 0); eprintTypeName(ptrElemType(ty)); eprintC1(62); return; }
  if (ty >= TY_STRUCT_BASE) { eprintC(115, 116, 114, 117, 99, 116, 0, 0); return; } // struct
  eprintC(117, 110, 107, 110, 111, 119, 110, 0); // unknown
}

@unsafe
function eprintQuotedName(node: AstNode): void {
  if (node.namePtr != 0 && node.nameLen > 0) {
    eprintC(32, 39, 0, 0, 0, 0, 0, 0); // " '"
    host_eprint(node.namePtr, node.nameLen);
    eprintC1(39); // "'"
  }
}

@unsafe
export function checkErrorCode(node: AstNode, errCode: i32, expectedTy: i32, actualTy: i32): void {
  gErrCount += 1;
  let ln: i32 = node.line if node.line > 0 else 1;
  let cl: i32 = node.col if node.col > 0 else 1;
  eprintI32(ln);
  eprintC1(58); // ':'
  eprintI32(cl);
  if (node.endLine > 0 && node.endCol > 0) {
    eprintC1(45); // '-'
    eprintI32(node.endLine);
    eprintC1(58); // ':'
    eprintI32(node.endCol);
  }
  if (gDiagLocale == 1) {
    // ": خطأ: "
    eprintC(58, 32, 0xD8, 0xAE, 0xD8, 0xB7, 0xD8, 0xA3);
    eprintC(58, 32, 0, 0, 0, 0, 0, 0);
    if (errCode == CERR_UNKNOWN_TYPE) {
      // "نوع غير معروف"
      eprintC(0xD9, 0x86, 0xD9, 0x88, 0xD8, 0xB9, 32, 0);
      eprintC(0xD8, 0xBA, 0xD9, 0x8A, 0xD8, 0xB1, 32, 0);
      eprintC(0xD9, 0x85, 0xD8, 0xB9, 0xD8, 0xB1, 0, 0);
      eprintC(0xD9, 0x88, 0xD9, 0x81, 0, 0, 0, 0);
      eprintQuotedName(node);
      eprintC1(10);
      return;
    } else if (errCode == CERR_UNDEFINED_IDENT) {
      // "معرف غير معرف"
      eprintC(0xD9, 0x85, 0xD8, 0xB9, 0xD8, 0xB1, 0xD9, 0x81);
      eprintC(32, 0xD8, 0xBA, 0xD9, 0x8A, 0xD8, 0xB1, 32);
      eprintC(0xD9, 0x85, 0xD8, 0xB9, 0xD8, 0xB1, 0xD9, 0x81);
      eprintQuotedName(node);
      eprintC1(10);
      return;
    } else if (errCode == CERR_UNDEFINED_FN) {
      // "دالة غير معرفة"
      eprintC(0xD8, 0xAF, 0xD8, 0xA7, 0xD9, 0x84, 0xD8, 0xA9);
      eprintC(32, 0xD8, 0xBA, 0xD9, 0x8A, 0xD8, 0xB1, 32);
      eprintC(0xD9, 0x85, 0xD8, 0xB9, 0xD8, 0xB1, 0xD9, 0x81);
      eprintC(0xD8, 0xA9, 0, 0, 0, 0, 0, 0);
      eprintQuotedName(node);
      eprintC1(10);
      return;
    } else if (errCode == CERR_TYPE_MISMATCH || errCode == CERR_RETURN_MISMATCH || errCode == CERR_ARG_TYPE_MISMATCH) {
      // "عدم تطابق النوع: "
      eprintC(0xD8, 0xB9, 0xD8, 0xAF, 0xD9, 0x85, 32, 0);
      eprintC(0xD8, 0xAA, 0xD8, 0xB7, 0xD8, 0xA7, 0xD8, 0xA8);
      eprintC(0xD9, 0x82, 32, 0xD8, 0xA7, 0xD9, 0x84, 0);
      eprintC(0xD9, 0x86, 0xD9, 0x88, 0xD8, 0xB9, 58, 32);
      eprintTypeName(expectedTy);
      eprintC(44, 32, 0, 0, 0, 0, 0, 0);
      eprintTypeName(actualTy);
      eprintC1(10);
      return;
    } else if (errCode == CERR_INVALID_ASSIGN) {
      // "هدف إسناد غير صالح"
      eprintC(0xD9, 0x87, 0xD8, 0xAF, 0xD9, 0x81, 32, 0);
      eprintC(0xD8, 0xA5, 0xD8, 0xB3, 0xD9, 0x86, 0xD8, 0xA7);
      eprintC(0xD8, 0xAF, 32, 0xD8, 0xBA, 0xD9, 0x8A, 0);
      eprintC(0xD8, 0xB1, 32, 0xD8, 0xB5, 0xD8, 0xA7, 0);
      eprintC(0xD9, 0x84, 0xD8, 0xAD, 0, 0, 0, 0);
      eprintC1(10);
      return;
    }
  }
  eprintC(58, 32, 101, 114, 114, 111, 114, 58); // ": error:"
  eprintC1(32); // " "

  if (errCode == CERR_UNKNOWN_TYPE) {
    eprintC(85, 110, 107, 110, 111, 119, 110, 0); // Unknown
    eprintC(32, 116, 121, 112, 101, 0, 0, 0); // " type"
    eprintQuotedName(node);
  } else if (errCode == CERR_UNDEFINED_IDENT) {
    eprintC(85, 110, 100, 101, 102, 105, 110, 101); // Undefine
    eprintC(100, 32, 105, 100, 101, 110, 116, 105); // "d identi"
    eprintC(102, 105, 101, 114, 0, 0, 0, 0); // "fier"
    eprintQuotedName(node);
  } else if (errCode == CERR_UNDEFINED_FN) {
    eprintC(85, 110, 100, 101, 102, 105, 110, 101); // Undefine
    eprintC(100, 32, 102, 117, 110, 99, 116, 105); // "d functi"
    eprintC(111, 110, 0, 0, 0, 0, 0, 0); // "on"
    eprintQuotedName(node);
  } else if (errCode == CERR_ARG_TYPE_MISMATCH) {
    eprintC(65, 114, 103, 117, 109, 101, 110, 116); // Argument
    eprintC(32, 116, 121, 112, 101, 32, 109, 105); // " type mi"
    eprintC(115, 109, 97, 116, 99, 104, 58, 32); // "smatch: "
    eprintC(101, 120, 112, 101, 99, 116, 101, 100); // expected
    eprintC1(32); eprintTypeName(expectedTy);
    eprintC(44, 32, 103, 111, 116, 32, 0, 0); // ", got "
    eprintTypeName(actualTy);
  } else if (errCode == CERR_ARITY_MISMATCH) {
    eprintC(87, 114, 111, 110, 103, 32, 97, 114); // Wrong ar
    eprintC(103, 117, 109, 101, 110, 116, 32, 99); // "gument c"
    eprintC(111, 117, 110, 116, 32, 102, 111, 114); // "ount for"
    eprintQuotedName(node);
  } else if (errCode == CERR_TYPE_MISMATCH) {
    eprintC(84, 121, 112, 101, 32, 109, 105, 115); // Type mis
    eprintC(109, 97, 116, 99, 104, 58, 32, 0); // "match: "
    eprintC(101, 120, 112, 101, 99, 116, 101, 100); // expected
    eprintC1(32); eprintTypeName(expectedTy);
    eprintC(44, 32, 103, 111, 116, 32, 0, 0); // ", got "
    eprintTypeName(actualTy);
  } else if (errCode == CERR_RETURN_MISMATCH) {
    eprintC(82, 101, 116, 117, 114, 110, 32, 116); // Return t
    eprintC(121, 112, 101, 32, 109, 105, 115, 109); // "ype mism"
    eprintC(97, 116, 99, 104, 58, 32, 0, 0); // "atch: "
    eprintC(101, 120, 112, 101, 99, 116, 101, 100); // expected
    eprintC1(32); eprintTypeName(expectedTy);
    eprintC(44, 32, 103, 111, 116, 32, 0, 0); // ", got "
    eprintTypeName(actualTy);
  } else if (errCode == CERR_VOID_RETURN) {
    eprintC(86, 111, 105, 100, 32, 102, 117, 110); // Void fun
    eprintC(99, 116, 105, 111, 110, 32, 99, 97); // "ction ca"
    eprintC(110, 110, 111, 116, 32, 114, 101, 116); // "nnot ret"
    eprintC(117, 114, 110, 32, 118, 97, 108, 117); // "urn valu"
    eprintC1(101); // "e"
  } else if (errCode == CERR_MISSING_RETURN) {
    eprintC(77, 105, 115, 115, 105, 110, 103, 32); // Missing 
    eprintC(114, 101, 116, 117, 114, 110, 32, 118); // "return v"
    eprintC(97, 108, 117, 101, 32, 111, 102, 32); // "alue of "
    eprintTypeName(expectedTy);
  } else if (errCode == CERR_INVALID_OP) {
    eprintC(73, 110, 118, 97, 108, 105, 100, 32); // Invalid 
    eprintC(111, 112, 101, 114, 97, 116, 111, 114); // operator
    eprintC(32, 102, 111, 114, 32, 0, 0, 0); // " for "
    eprintTypeName(actualTy);
  } else if (errCode == CERR_INVALID_ASSIGN) {
    eprintC(73, 110, 118, 97, 108, 105, 100, 32); // Invalid 
    eprintC(97, 115, 115, 105, 103, 110, 109, 101); // assignme
    eprintC(110, 116, 32, 116, 97, 114, 103, 101); // "nt targe"
    eprintC1(116); // "t"
  } else if (errCode == CERR_NOT_A_STRUCT) {
    eprintC(77, 101, 109, 98, 101, 114, 32, 97); // Member a
    eprintC(99, 99, 101, 115, 115, 32, 111, 110); // "ccess on"
    eprintC(32, 110, 111, 110, 45, 115, 116, 114); // " non-str"
    eprintC(117, 99, 116, 32, 116, 121, 112, 101); // "uct type"
  } else if (errCode == CERR_UNKNOWN_FIELD) {
    eprintC(85, 110, 107, 110, 111, 119, 110, 32); // Unknown 
    eprintC(102, 105, 101, 108, 100, 0, 0, 0); // field
    eprintQuotedName(node);
  } else if (errCode == CERR_SSA_REASSIGN) {
    eprintC(67, 97, 110, 110, 111, 116, 32, 114); // Cannot r
    eprintC(101, 97, 115, 115, 105, 103, 110, 32); // "eassign "
    eprintC(83, 83, 65, 32, 118, 97, 114, 0); // "SSA var"
    eprintQuotedName(node);
  } else if (errCode == CERR_SSA_DOM) {
    eprintC(83, 83, 65, 32, 118, 97, 114, 0); // "SSA var"
    eprintQuotedName(node);
    eprintC(32, 110, 111, 116, 32, 100, 111, 109); // " not dom"
    eprintC(105, 110, 97, 116, 101, 100, 0, 0); // inated
  } else if (errCode == CERR_UNKNOWN_LABEL) {
    eprintC(85, 110, 107, 110, 111, 119, 110, 32); // Unknown 
    eprintC(98, 114, 97, 110, 99, 104, 32, 116); // "branch t"
    eprintC(97, 114, 103, 101, 116, 0, 0, 0); // arget
    eprintQuotedName(node);
  } else if (errCode == CERR_BRANCH_ARITY) {
    eprintC(66, 114, 97, 110, 99, 104, 32, 97); // Branch a
    eprintC(114, 103, 117, 109, 101, 110, 116, 32); // "rgument "
    eprintC(99, 111, 117, 110, 116, 32, 109, 105); // "count mi"
    eprintC(115, 109, 97, 116, 99, 104, 0, 0); // smatch
    eprintQuotedName(node);
  } else if (errCode == CERR_REQUIRES_FAILED) {
    eprintC(82, 101, 113, 117, 105, 114, 101, 115); // Requires
    eprintC(32, 99, 111, 110, 115, 116, 114, 97); // " constra"
    eprintC(105, 110, 116, 32, 118, 105, 111, 108); // "int viol"
    eprintC(97, 116, 101, 100, 0, 0, 0, 0); // "ated"
    eprintQuotedName(node);
  } else if (errCode == CERR_ONTOLOGY_ERROR) {
    eprintC(79, 110, 116, 111, 108, 111, 103, 121); // Ontology
    eprintC(32, 99, 111, 110, 115, 105, 115, 116); // " consist"
    eprintC(101, 110, 99, 121, 32, 101, 114, 114); // "ency err"
    eprintC(111, 114, 0, 0, 0, 0, 0, 0); // "or"
    eprintQuotedName(node);
  } else if (errCode == CERR_DI_ERROR) {
    eprintC(68, 73, 32, 119, 105, 114, 105, 110); // DI wirin
    eprintC(103, 32, 101, 114, 114, 111, 114, 0); // "g error"
    eprintQuotedName(node);
  } else {
    eprintC(83, 101, 109, 97, 110, 116, 105, 99); // Semantic
    eprintC(32, 101, 114, 114, 111, 114, 0, 0); // " error"
    eprintQuotedName(node);
  }
  eprintC1(10); // '\n'
  if (gAccumulateErrors == 0 && gExitOnError != 0) host_exit(1);
}

let gExitOnError: i32 = 1;
@unsafe
export function setCheckerExitOnError(flag: i32): void {
  gExitOnError = flag;
}

@unsafe
export function checkError(node: AstNode): void {
  checkErrorCode(node, CERR_UNKNOWN, 0, 0);
}

@unsafe
function fnvHash256(namePtr: usize, nameLen: i32): i32 {
  let h: i32 = -2128831035; // 0x811c9dc5
  let i: i32 = 0;
  while (i < nameLen) {
    h = (h ^ (load<u8>(namePtr + (i as usize)) as i32)) * 16777619;
    i += 1;
  }
  return h & 255;
}

function unwrapNewtypeOnce(ctx: CheckContext, ty: i32): i32 {
  if (!isNewtypeId(ty)) return ty;
  let id: i32 = ty - TY_NEWTYPE_BASE;
  let cur: usize = ctx.firstNewtype;
  while (cur != 0) {
    let nt = changetype<NewtypeInfo>(cur);
    if (nt.id == id) {
      if (nt.baseType == 0 && nt.typeNode != 0) {
        nt.baseType = -1;
        let bt: i32 = resolveTypeNode(ctx, nt.typeNode);
        nt.baseType = bt if bt != 0 else TY_I32;
      }
      return nt.baseType if nt.baseType > 0 else TY_I32;
    }
    cur = nt.next;
  }
  return TY_I32;
}

export function unwrapNewtype(ctx: CheckContext, ty: i32): i32 {
  let cur: i32 = ty;
  let depth: i32 = 0;
  while (isNewtypeId(cur) && depth < 16) {
    let next: i32 = unwrapNewtypeOnce(ctx, cur);
    if (next == cur) break;
    cur = next;
    depth += 1;
  }
  return cur;
}

function unwrapPhysicalType(ctx: CheckContext, ty: i32): i32 {
  let u: i32 = unwrapNewtype(ctx, ty);
  if (u >= TY_NEWTYPE_LIMIT) {
    let elem: i32 = ptrElemType(u);
    return makePtrType(unwrapPhysicalType(ctx, elem));
  }
  return u;
}

function isCompatibleType(ctx: CheckContext, expected: i32, actual: i32): bool {
  if (expected == actual) return true;
  // Nominal newtype checks: distinct newtypes are incompatible, while a newtype is compatible with its own baseType
  if (isNewtypeId(expected) && isNewtypeId(actual)) {
    if (unwrapNewtypeOnce(ctx, expected) == actual || unwrapNewtypeOnce(ctx, actual) == expected) return true;
    return false;
  }
  if (isNewtypeId(expected)) return isCompatibleType(ctx, unwrapNewtype(ctx, expected), actual);
  if (isNewtypeId(actual)) return isCompatibleType(ctx, expected, unwrapNewtype(ctx, actual));
  // String type: compatible with ptr<u8> and usize, incompatible with integers/bools
  if ((expected == TY_STR && (actual == TY_PTR_U8 || actual == TY_USIZE)) || ((expected == TY_PTR_U8 || expected == TY_USIZE) && actual == TY_STR)) return true;
  if (expected == TY_STR || actual == TY_STR) return false;
  // Disallow bool <-> integers/pointers
  if ((expected == TY_BOOL) != (actual == TY_BOOL)) return false;
  // Allow usize <-> typed ptr<T>, and ptr<Struct> <-> Struct for the same struct
  if ((expected == TY_USIZE && isTypedPtr(actual)) || (isTypedPtr(expected) && actual == TY_USIZE)) return true;
  if (isTypedPtr(expected) && isStructId(actual) && ptrElemType(expected) == actual) return true;
  if (isStructId(expected) && isTypedPtr(actual) && ptrElemType(actual) == expected) return true;
  if ((isTypedPtr(expected) && !isPtrType(actual)) || (!isPtrType(expected) && isTypedPtr(actual))) return false;
  // i32 / u8 / u32 / usize are 32-bit integer-compatible in Stage-0
  let expInt: bool = expected == TY_I32 || expected == TY_U8 || expected == TY_I8 || expected == TY_I16 || expected == TY_U16 || expected == TY_U32 || expected == TY_USIZE;
  let actInt: bool = actual == TY_I32 || actual == TY_U8 || actual == TY_I8 || actual == TY_I16 || actual == TY_U16 || actual == TY_U32 || actual == TY_USIZE;
  if (expInt && actInt) return true;
  // Allow i32/u32/i64/u64 conversions
  if ((expected == TY_I64 || expected == TY_U64) && (actual == TY_I32 || actual == TY_U32 || actual == TY_I64 || actual == TY_U64)) return true;
  if (expected == TY_F32 && (actual == TY_F64 || actual == TY_F32)) return true;
  if (expected == TY_F64 && actual == TY_F32) return true;
  if (isFloatType(expected) && isFloatType(actual)) return true;
  // Allow usize / null (i32) <-> struct/class pointer in low-level & managed code
  if (expected == TY_USIZE && isStructId(actual)) return true;
  if (isStructId(expected) && (actual == TY_USIZE || actual == TY_I32)) return true;
  return false;
}

@unsafe
function findNewtype(ctx: CheckContext, namePtr: usize, nameLen: i32): usize {
  if (ctx.newtypeBuckets != 0) {
    let bIdx: i32 = fnvHash256(namePtr, nameLen);
    let cur: usize = load<usize>(ctx.newtypeBuckets + ((bIdx * 8) as usize));
    while (cur != 0) {
      let nt = changetype<NewtypeInfo>(cur);
      if (sliceEq(nt.namePtr, nt.nameLen, namePtr, nameLen)) return cur;
      cur = nt.hashNext;
    }
    return 0;
  }
  let cur = ctx.firstNewtype;
  while (cur != 0) {
    let nt = changetype<NewtypeInfo>(cur);
    if (sliceEq(nt.namePtr, nt.nameLen, namePtr, nameLen)) return cur;
    cur = nt.next;
  }
  return 0;
}

@unsafe
function findStruct(ctx: CheckContext, namePtr: usize, nameLen: i32): usize {
  if (ctx.structBuckets != 0) {
    let bIdx: i32 = fnvHash256(namePtr, nameLen);
    let cur: usize = load<usize>(ctx.structBuckets + ((bIdx * 8) as usize));
    while (cur != 0) {
      let st = changetype<StructInfo>(cur);
      if (sliceEq(st.namePtr, st.nameLen, namePtr, nameLen)) return cur;
      cur = st.hashNext;
    }
    return 0;
  }
  let cur = ctx.firstStruct;
  while (cur != 0) {
    let st = changetype<StructInfo>(cur);
    if (sliceEq(st.namePtr, st.nameLen, namePtr, nameLen)) return cur;
    cur = st.next;
  }
  return 0;
}

function findStructById(ctx: CheckContext, id: i32): usize {
  let cur = ctx.firstStruct;
  while (cur != 0) {
    let st = changetype<StructInfo>(cur);
    if (st.id == id) return cur;
    cur = st.next;
  }
  return 0;
}

@unsafe
function findFn(ctx: CheckContext, namePtr: usize, nameLen: i32): usize {
  if (ctx.fnBuckets != 0) {
    let bIdx: i32 = fnvHash256(namePtr, nameLen);
    let cur: usize = load<usize>(ctx.fnBuckets + ((bIdx * 8) as usize));
    while (cur != 0) {
      let f = changetype<FnInfo>(cur);
      if (sliceEq(f.namePtr, f.nameLen, namePtr, nameLen)) return cur;
      cur = f.hashNext;
    }
    return 0;
  }
  let cur = ctx.firstFn;
  while (cur != 0) {
    let f = changetype<FnInfo>(cur);
    if (sliceEq(f.namePtr, f.nameLen, namePtr, nameLen)) return cur;
    cur = f.next;
  }
  return 0;
}

@unsafe
function findGlobal(ctx: CheckContext, namePtr: usize, nameLen: i32): usize {
  if (ctx.globalBuckets != 0) {
    let bIdx: i32 = fnvHash256(namePtr, nameLen);
    let cur: usize = load<usize>(ctx.globalBuckets + ((bIdx * 8) as usize));
    while (cur != 0) {
      let g = changetype<GlobalInfo>(cur);
      if (sliceEq(g.namePtr, g.nameLen, namePtr, nameLen)) return cur;
      cur = g.hashNext;
    }
    return 0;
  }
  let cur = ctx.firstGlobal;
  while (cur != 0) {
    let g = changetype<GlobalInfo>(cur);
    if (sliceEq(g.namePtr, g.nameLen, namePtr, nameLen)) return cur;
    cur = g.next;
  }
  return 0;
}

function findLocal(ctx: CheckContext, namePtr: usize, nameLen: i32): usize {
  let cur = ctx.firstLocal;
  while (cur != 0) {
    let l = changetype<LocalInfo>(cur);
    if (sliceEq(l.namePtr, l.nameLen, namePtr, nameLen)) return cur;
    cur = l.next;
  }
  return 0;
}

function findLocalByIdx(ctx: CheckContext, idx: i32): usize {
  let cur = ctx.firstLocal;
  while (cur != 0) {
    let l = changetype<LocalInfo>(cur);
    if (l.localIdx == idx) return cur;
    cur = l.next;
  }
  return 0;
}

function resolveTypeNode(ctx: CheckContext, typeNodePtr: usize): i32 {
  if (typeNodePtr == 0) return TY_VOID;
  let node = changetype<AstNode>(typeNodePtr);
  let p = node.namePtr;
  let l = node.nameLen;
  // void
  if (chkMatchLit(p, l, 118, 111, 105, 100, 0, 0, 0, 0, 0, 0, 4)) return TY_VOID;
  // i32
  if (chkMatchLit(p, l, 105, 51, 50, 0, 0, 0, 0, 0, 0, 0, 3)) return TY_I32;
  // i8
  if (chkMatchLit(p, l, 105, 56, 0, 0, 0, 0, 0, 0, 0, 0, 2)) return TY_I8;
  // u8
  if (chkMatchLit(p, l, 117, 56, 0, 0, 0, 0, 0, 0, 0, 0, 2)) return TY_U8;
  // i16
  if (chkMatchLit(p, l, 105, 49, 54, 0, 0, 0, 0, 0, 0, 0, 3)) return TY_I16;
  // u16
  if (chkMatchLit(p, l, 117, 49, 54, 0, 0, 0, 0, 0, 0, 0, 3)) return TY_U16;
  // u32
  if (chkMatchLit(p, l, 117, 51, 50, 0, 0, 0, 0, 0, 0, 0, 3)) return TY_U32;
  // i64
  if (chkMatchLit(p, l, 105, 54, 52, 0, 0, 0, 0, 0, 0, 0, 3)) return TY_I64;
  // u64
  if (chkMatchLit(p, l, 117, 54, 52, 0, 0, 0, 0, 0, 0, 0, 3)) return TY_U64;
  // f32
  if (chkMatchLit(p, l, 102, 51, 50, 0, 0, 0, 0, 0, 0, 0, 3)) return TY_F32;
  // f64
  if (chkMatchLit(p, l, 102, 54, 52, 0, 0, 0, 0, 0, 0, 0, 3)) return TY_F64;
  // f16
  if (chkMatchLit(p, l, 102, 49, 54, 0, 0, 0, 0, 0, 0, 0, 3)) return TY_F16;
  // bf16
  if (chkMatchLit(p, l, 98, 102, 49, 54, 0, 0, 0, 0, 0, 0, 4)) return TY_BF16;
  // f8e4m3
  if (chkMatchLit(p, l, 102, 56, 101, 52, 109, 51, 0, 0, 0, 0, 6)) return TY_F8E4M3;
  // f8e5m2
  if (chkMatchLit(p, l, 102, 56, 101, 53, 109, 50, 0, 0, 0, 0, 6)) return TY_F8E5M2;
  // ptr<T> -> struct ptr or TY_PTR_* / TY_PTR_TAG
  if (chkMatchLit(p, l, 112, 116, 114, 0, 0, 0, 0, 0, 0, 0, 3)) {
    if (node.firstChild != 0) {
      let inner = resolveTypeNode(ctx, node.firstChild);
      return makePtrType(inner);
    }
    return TY_PTR_I32;
  }
  // bool
  if (chkMatchLit(p, l, 98, 111, 111, 108, 0, 0, 0, 0, 0, 0, 4)) return TY_BOOL;
  // usize
  if (chkMatchLit(p, l, 117, 115, 105, 122, 101, 0, 0, 0, 0, 0, 5)) return TY_USIZE;
  // Slice
  if (chkMatchLit(p, l, 83, 108, 105, 99, 101, 0, 0, 0, 0, 0, 5)) return TY_USIZE;
  // Fn
  if (chkMatchLit(p, l, 70, 110, 0, 0, 0, 0, 0, 0, 0, 0, 2)) return TY_USIZE;

  let ntPtr = findNewtype(ctx, p, l);
  if (ntPtr != 0) {
    let nt = changetype<NewtypeInfo>(ntPtr);
    if (nt.baseType == 0 && nt.typeNode != 0) {
      nt.baseType = -1;
      let bt: i32 = resolveTypeNode(ctx, nt.typeNode);
      nt.baseType = bt if bt != 0 else TY_I32;
    }
    return TY_NEWTYPE_BASE + nt.id;
  }

  let stPtr = findStruct(ctx, p, l);
  if (stPtr != 0) {
    return TY_STRUCT_BASE + changetype<StructInfo>(stPtr).id;
  }
  checkErrorCode(node, CERR_UNKNOWN_TYPE, 0, 0);
  return TY_I32;
}

export function typeByteSize(ty: i32): i32 {
  if (ty == TY_U8 || ty == TY_I8 || ty == TY_F8E4M3 || ty == TY_F8E5M2) return 1;
  if (ty == TY_U16 || ty == TY_I16 || ty == TY_F16 || ty == TY_BF16) return 2;
  if (ty == TY_F64 || ty == TY_I64 || ty == TY_U64) return 8;
  if (ty == TY_VOID) return 0;
  return 4;
}

@unsafe
function pushArgType(ctx: CheckContext, ty: i32): void {
  let idx: i32 = ctx.argTypesTop;
  ctx.argTypesTop += 1;
  if (idx >= ctx.argTypesCap) {
    let newCap: i32 = ctx.argTypesCap * 2 if ctx.argTypesCap > 0 else 256;
    while (newCap <= idx) newCap = newCap * 2;
    let newPtr: usize = alloc(newCap * 4);
    let ci: i32 = 0;
    while (ci < ctx.argTypesCap) {
      store<i32>(newPtr + ((ci * 4) as usize), load<i32>(ctx.argTypesPtr + ((ci * 4) as usize)));
      ci += 1;
    }
    ctx.argTypesPtr = newPtr;
    ctx.argTypesCap = newCap;
  }
  store<i32>(ctx.argTypesPtr + ((idx * 4) as usize), ty);
}

@unsafe
function addLocal(ctx: CheckContext, namePtr: usize, nameLen: i32, typeId: i32, defBlock: i32): i32 {
  let idx = ctx.localCount;
  ctx.localCount += 1;
  if (ctx.localTypesPtr != 0) {
    if (idx >= ctx.localTypesCap) {
      let newCap = ctx.localTypesCap * 2 if ctx.localTypesCap > 0 else 256;
      while (newCap <= idx) newCap = newCap * 2;
      let newPtr = alloc(newCap * 4);
      let ci = 0;
      while (ci < ctx.localTypesCap) {
        store<i32>(newPtr + ((ci * 4) as usize), load<i32>(ctx.localTypesPtr + ((ci * 4) as usize)));
        ci += 1;
      }
      ctx.localTypesPtr = newPtr;
      ctx.localTypesCap = newCap;
    }
    store<i32>(ctx.localTypesPtr + ((idx * 4) as usize), unwrapPhysicalType(ctx, typeId));
  }
  let lPtr = alloc(48);
  let l = changetype<LocalInfo>(lPtr);
  l.namePtr = namePtr;
  l.nameLen = nameLen;
  l.typeId = typeId;
  l.localIdx = idx;
  l.depth = ctx.scopeDepth;
  l.defBlock = defBlock;
  l.initialized = 1;
  // Prepend so inner scopes shadow outer scopes
  l.next = ctx.firstLocal;
  ctx.firstLocal = lPtr;
  return idx;
}

function popScopeLocals(ctx: CheckContext, depth: i32): void {
  while (ctx.firstLocal != 0) {
    let l = changetype<LocalInfo>(ctx.firstLocal);
    if (l.depth < depth) break;
    ctx.firstLocal = l.next;
  }
}

@unsafe
function checkBuiltinCall(ctx: CheckContext, node: AstNode, cp: usize, cl: i32): i32 {
  // __qty(val, unit)
  if (cl == 5 && load<u8>(cp) == 95 && load<u8>(cp + 1) == 95 && load<u8>(cp + 2) == 113 && load<u8>(cp + 3) == 116 && load<u8>(cp + 4) == 121) {
    node.resolvedIdx = -10;
    node.resolvedType = TY_F64;
    return TY_F64;
  }
  // load
  if (chkMatchLit(cp, cl, 108, 111, 97, 100, 0, 0, 0, 0, 0, 0, 4)) {
    let ty = resolveTypeNode(ctx, node.extra);
    node.resolvedIdx = -2; // builtin load
    node.resolvedType = unwrapPhysicalType(ctx, ty);
    return ty;
  }
  // store
  if (chkMatchLit(cp, cl, 115, 116, 111, 114, 101, 0, 0, 0, 0, 0, 5)) {
    let ty = resolveTypeNode(ctx, node.extra);
    node.resolvedIdx = -3; // builtin store
    node.resolvedType = TY_VOID;
    if (node.extra != 0) changetype<AstNode>(node.extra).resolvedType = unwrapPhysicalType(ctx, ty);
    return TY_VOID;
  }
  // changetype
  if (chkMatchLit(cp, cl, 99, 104, 97, 110, 103, 101, 116, 121, 112, 101, 10)) {
    let ty = resolveTypeNode(ctx, node.extra);
    node.resolvedIdx = -4; // builtin changetype
    node.resolvedType = unwrapPhysicalType(ctx, ty);
    return ty;
  }
  // atomicLoad<T>(ptr, order) -> -20
  if (chkMatchLit(cp, cl, 97, 116, 111, 109, 105, 99, 76, 111, 97, 100, 10)) {
    let ty = resolveTypeNode(ctx, node.extra) if node.extra != 0 else TY_I32;
    if (node.extra == 0 && node.firstChild != 0) {
      let pTy = changetype<AstNode>(node.firstChild).resolvedType;
      if (isPtrType(pTy)) ty = ptrElemType(pTy);
    }
    let physTy = unwrapPhysicalType(ctx, ty);
    if (node.extra != 0) changetype<AstNode>(node.extra).resolvedType = physTy;
    node.resolvedIdx = -20;
    node.resolvedType = physTy;
    return ty;
  }
  // atomicStore<T>(ptr, val, order) -> -21
  if (cl == 11 && chkMatchLit(cp, 6, 97, 116, 111, 109, 105, 99, 0, 0, 0, 0, 6) && chkMatchLit(cp + 6, 5, 83, 116, 111, 114, 101, 0, 0, 0, 0, 0, 5)) {
    let ty = resolveTypeNode(ctx, node.extra) if node.extra != 0 else TY_I32;
    if (node.extra == 0 && node.firstChild != 0) {
      let pTy = changetype<AstNode>(node.firstChild).resolvedType;
      if (isPtrType(pTy)) ty = ptrElemType(pTy);
    }
    if (node.extra != 0) changetype<AstNode>(node.extra).resolvedType = unwrapPhysicalType(ctx, ty);
    node.resolvedIdx = -21;
    node.resolvedType = TY_VOID;
    return TY_VOID;
  }
  // atomicCas<T>(ptr, expected, desired, order) -> -22
  if (chkMatchLit(cp, cl, 97, 116, 111, 109, 105, 99, 67, 97, 115, 0, 9)) {
    let ty = resolveTypeNode(ctx, node.extra) if node.extra != 0 else TY_I32;
    if (node.extra == 0 && node.firstChild != 0) {
      let pTy = changetype<AstNode>(node.firstChild).resolvedType;
      if (isPtrType(pTy)) ty = ptrElemType(pTy);
    }
    let physTy = unwrapPhysicalType(ctx, ty);
    if (node.extra != 0) changetype<AstNode>(node.extra).resolvedType = physTy;
    node.resolvedIdx = -22;
    node.resolvedType = physTy;
    return ty;
  }
  // atomicAdd<T>(ptr, delta, order) -> -23
  if (chkMatchLit(cp, cl, 97, 116, 111, 109, 105, 99, 65, 100, 100, 0, 9)) {
    let ty = resolveTypeNode(ctx, node.extra) if node.extra != 0 else TY_I32;
    if (node.extra == 0 && node.firstChild != 0) {
      let pTy = changetype<AstNode>(node.firstChild).resolvedType;
      if (isPtrType(pTy)) ty = ptrElemType(pTy);
    }
    let physTy = unwrapPhysicalType(ctx, ty);
    if (node.extra != 0) changetype<AstNode>(node.extra).resolvedType = physTy;
    node.resolvedIdx = -23;
    node.resolvedType = physTy;
    return ty;
  }
  // fence(order) -> -24
  if (chkMatchLit(cp, cl, 102, 101, 110, 99, 101, 0, 0, 0, 0, 0, 5)) {
    node.resolvedIdx = -24;
    node.resolvedType = TY_VOID;
    return TY_VOID;
  }
  // atomicWait32(ptr, expected, timeoutNs) -> -25
  if (cl == 12 && chkMatchLit(cp, 6, 97, 116, 111, 109, 105, 99, 0, 0, 0, 0, 6) && chkMatchLit(cp + 6, 6, 87, 97, 105, 116, 51, 50, 0, 0, 0, 0, 6)) {
    node.resolvedIdx = -25;
    node.resolvedType = TY_I32;
    return TY_I32;
  }
  // atomicNotify(ptr, count) -> -26
  if (cl == 12 && chkMatchLit(cp, 6, 97, 116, 111, 109, 105, 99, 0, 0, 0, 0, 6) && chkMatchLit(cp + 6, 6, 78, 111, 116, 105, 102, 121, 0, 0, 0, 0, 6)) {
    node.resolvedIdx = -26;
    node.resolvedType = TY_I32;
    return TY_I32;
  }
  // threadYield() -> -27
  if (cl == 11 && chkMatchLit(cp, 6, 116, 104, 114, 101, 97, 100, 0, 0, 0, 0, 6) && chkMatchLit(cp + 6, 5, 89, 105, 101, 108, 100, 0, 0, 0, 0, 0, 5)) {
    node.resolvedIdx = -27;
    node.resolvedType = TY_VOID;
    return TY_VOID;
  }
  // atomicExchange / atomicAnd / atomicOr / atomicXor / atomicSub / atomicMin / atomicMax -> -45..-51
  let rmwIdx: i32 = 0;
  if (cl == 14 && chkMatchLit(cp, 6, 97, 116, 111, 109, 105, 99, 0, 0, 0, 0, 6) && chkMatchLit(cp + 6, 8, 69, 120, 99, 104, 97, 110, 103, 101, 0, 0, 8)) {
    rmwIdx = -45;
  } else if (chkMatchLit(cp, cl, 97, 116, 111, 109, 105, 99, 65, 110, 100, 0, 9)) {
    rmwIdx = -46;
  } else if (chkMatchLit(cp, cl, 97, 116, 111, 109, 105, 99, 79, 114, 0, 0, 8)) {
    rmwIdx = -47;
  } else if (chkMatchLit(cp, cl, 97, 116, 111, 109, 105, 99, 88, 111, 114, 0, 9)) {
    rmwIdx = -48;
  } else if (chkMatchLit(cp, cl, 97, 116, 111, 109, 105, 99, 83, 117, 98, 0, 9)) {
    rmwIdx = -49;
  } else if (chkMatchLit(cp, cl, 97, 116, 111, 109, 105, 99, 77, 105, 110, 0, 9)) {
    rmwIdx = -50;
  } else if (chkMatchLit(cp, cl, 97, 116, 111, 109, 105, 99, 77, 97, 120, 0, 9)) {
    rmwIdx = -51;
  }
  if (rmwIdx != 0) {
    let ty = resolveTypeNode(ctx, node.extra) if node.extra != 0 else TY_I32;
    if (node.extra == 0 && node.firstChild != 0) {
      let pTy = changetype<AstNode>(node.firstChild).resolvedType;
      if (isPtrType(pTy)) ty = ptrElemType(pTy);
    }
    let physTy = unwrapPhysicalType(ctx, ty);
    if (node.extra != 0) changetype<AstNode>(node.extra).resolvedType = physTy;
    node.resolvedIdx = rmwIdx;
    node.resolvedType = physTy;
    return ty;
  }
  // atomicWait64(ptr, expected, timeoutNs) -> -52
  if (cl == 12 && chkMatchLit(cp, 6, 97, 116, 111, 109, 105, 99, 0, 0, 0, 0, 6) && chkMatchLit(cp + 6, 6, 87, 97, 105, 116, 54, 52, 0, 0, 0, 0, 6)) {
    node.resolvedIdx = -52;
    node.resolvedType = TY_I32;
    return TY_I32;
  }
  // subgroup_ballot(pred) -> -53
  if (cl == 15 && chkMatchLit(cp, 9, 115, 117, 98, 103, 114, 111, 117, 112, 95, 0, 9) && chkMatchLit(cp + 9, 6, 98, 97, 108, 108, 111, 116, 0, 0, 0, 0, 6)) {
    node.resolvedIdx = -53;
    node.resolvedType = TY_I32;
    return TY_I32;
  }
  // threadId() -> -54
  if (chkMatchLit(cp, cl, 116, 104, 114, 101, 97, 100, 73, 100, 0, 0, 8)) {
    node.resolvedIdx = -54;
    node.resolvedType = TY_I32;
    return TY_I32;
  }
  // callIndirect1(fnPtr, arg0) -> -55
  if (cl == 13 && chkMatchLit(cp, 6, 99, 97, 108, 108, 73, 110, 0, 0, 0, 0, 6) && chkMatchLit(cp + 6, 7, 100, 105, 114, 101, 99, 116, 49, 0, 0, 0, 7)) {
    node.resolvedIdx = -55;
    node.resolvedType = TY_I32;
    return TY_I32;
  }
  // callIndirectRange(fnPtr, lo, hi, ctx) -> -56
  if (cl == 17 && chkMatchLit(cp, 6, 99, 97, 108, 108, 73, 110, 0, 0, 0, 0, 6) && chkMatchLit(cp + 6, 10, 100, 105, 114, 101, 99, 116, 82, 97, 110, 103, 10) && load<u8>(cp + 16) == 101) {
    node.resolvedIdx = -56;
    node.resolvedType = TY_I32;
    return TY_I32;
  }
  // workgroupLoadF32(idx) -> -39
  if (cl == 16 && chkMatchLit(cp, 10, 119, 111, 114, 107, 103, 114, 111, 117, 112, 76, 10) && chkMatchLit(cp + 10, 6, 111, 97, 100, 70, 51, 50, 0, 0, 0, 0, 6)) {
    node.resolvedIdx = -39;
    node.resolvedType = TY_F32;
    return TY_F32;
  }
  // workgroupStoreF32(idx, val) -> -40
  if (cl == 17 && chkMatchLit(cp, 10, 119, 111, 114, 107, 103, 114, 111, 117, 112, 83, 10) && chkMatchLit(cp + 10, 7, 116, 111, 114, 101, 70, 51, 50, 0, 0, 0, 7)) {
    node.resolvedIdx = -40;
    node.resolvedType = TY_VOID;
    return TY_VOID;
  }
  // thread_id_x / y / z -> -30, -31, -32
  if (cl == 11 && chkMatchLit(cp, 10, 116, 104, 114, 101, 97, 100, 95, 105, 100, 95, 10)) {
    let axis = load<u8>(cp + 10);
    if (axis == 120) { node.resolvedIdx = -30; node.resolvedType = TY_I32; return TY_I32; }
    if (axis == 121) { node.resolvedIdx = -31; node.resolvedType = TY_I32; return TY_I32; }
    if (axis == 122) { node.resolvedIdx = -32; node.resolvedType = TY_I32; return TY_I32; }
  }
  // workgroup_id_x / y / z -> -33, -90, -91
  if (cl == 14 && chkMatchLit(cp, 10, 119, 111, 114, 107, 103, 114, 111, 117, 112, 95, 10) && chkMatchLit(cp + 10, 3, 105, 100, 95, 0, 0, 0, 0, 0, 0, 0, 3)) {
    let axisW = load<u8>(cp + 13);
    if (axisW == 120) { node.resolvedIdx = -33; node.resolvedType = TY_I32; return TY_I32; }
    if (axisW == 121) { node.resolvedIdx = -90; node.resolvedType = TY_I32; return TY_I32; }
    if (axisW == 122) { node.resolvedIdx = -91; node.resolvedType = TY_I32; return TY_I32; }
  }
  // local_id_x / y / z -> -34, -92, -93
  if (cl == 10 && chkMatchLit(cp, 9, 108, 111, 99, 97, 108, 95, 105, 100, 95, 0, 9)) {
    let axisL = load<u8>(cp + 9);
    if (axisL == 120) { node.resolvedIdx = -34; node.resolvedType = TY_I32; return TY_I32; }
    if (axisL == 121) { node.resolvedIdx = -92; node.resolvedType = TY_I32; return TY_I32; }
    if (axisL == 122) { node.resolvedIdx = -93; node.resolvedType = TY_I32; return TY_I32; }
  }
  // subgroup_size -> -94
  if (cl == 13 && chkMatchLit(cp, 9, 115, 117, 98, 103, 114, 111, 117, 112, 95, 0, 9) && chkMatchLit(cp + 9, 4, 115, 105, 122, 101, 0, 0, 0, 0, 0, 0, 4)) {
    node.resolvedIdx = -94;
    node.resolvedType = TY_I32;
    return TY_I32;
  }
  // subgroup_id -> -35
  if (cl == 11 && chkMatchLit(cp, 9, 115, 117, 98, 103, 114, 111, 117, 112, 95, 0, 9) && chkMatchLit(cp + 9, 2, 105, 100, 0, 0, 0, 0, 0, 0, 0, 0, 2)) {
    node.resolvedIdx = -35;
    node.resolvedType = TY_I32;
    return TY_I32;
  }
  // workgroup_barrier -> -36
  if (cl == 17 && chkMatchLit(cp, 10, 119, 111, 114, 107, 103, 114, 111, 117, 112, 95, 10) && chkMatchLit(cp + 10, 7, 98, 97, 114, 114, 105, 101, 114, 0, 0, 0, 7)) {
    node.resolvedIdx = -36;
    node.resolvedType = TY_VOID;
    return TY_VOID;
  }
  // subgroup_reduce_add_f32 -> -37
  if (cl == 23 && chkMatchLit(cp, 9, 115, 117, 98, 103, 114, 111, 117, 112, 95, 0, 9) && chkMatchLit(cp + 9, 10, 114, 101, 100, 117, 99, 101, 95, 97, 100, 100, 10) && chkMatchLit(cp + 19, 4, 95, 102, 51, 50, 0, 0, 0, 0, 0, 0, 4)) {
    node.resolvedIdx = -37;
    node.resolvedType = TY_F32;
    return TY_F32;
  }
  // subgroup_shuffle_f32 -> -38
  if (cl == 20 && chkMatchLit(cp, 9, 115, 117, 98, 103, 114, 111, 117, 112, 95, 0, 9) && chkMatchLit(cp + 9, 8, 115, 104, 117, 102, 102, 108, 101, 95, 0, 0, 8) && chkMatchLit(cp + 17, 3, 102, 51, 50, 0, 0, 0, 0, 0, 0, 0, 3)) {
    node.resolvedIdx = -38;
    node.resolvedType = TY_F32;
    return TY_F32;
  }
  // mma_f32(a, b, acc) -> -95
  if (cl == 7 && chkMatchLit(cp, 7, 109, 109, 97, 95, 102, 51, 50, 0, 0, 0, 7)) {
    let ac = node.firstChild;
    while (ac != 0) {
      checkExpr(ctx, ac);
      ac = changetype<AstNode>(ac).next;
    }
    node.resolvedIdx = -95;
    node.resolvedType = TY_F32;
    return TY_F32;
  }
  // __ms_sym_ptr() -> -41, __ms_sym_count() -> -42, __ms_prop_ptr() -> -43, __ms_prop_count() -> -44
  if (cl == 12 && chkMatchLit(cp, 8, 95, 95, 109, 115, 95, 115, 121, 109, 0, 0, 8) && chkMatchLit(cp + 8, 4, 95, 112, 116, 114, 0, 0, 0, 0, 0, 0, 4)) {
    node.resolvedIdx = -41;
    node.resolvedType = TY_USIZE;
    return TY_USIZE;
  }
  if (cl == 14 && chkMatchLit(cp, 8, 95, 95, 109, 115, 95, 115, 121, 109, 0, 0, 8) && chkMatchLit(cp + 8, 6, 95, 99, 111, 117, 110, 116, 0, 0, 0, 0, 6)) {
    node.resolvedIdx = -42;
    node.resolvedType = TY_I32;
    return TY_I32;
  }
  if (cl == 13 && chkMatchLit(cp, 9, 95, 95, 109, 115, 95, 112, 114, 111, 112, 0, 9) && chkMatchLit(cp + 9, 4, 95, 112, 116, 114, 0, 0, 0, 0, 0, 0, 4)) {
    node.resolvedIdx = -43;
    node.resolvedType = TY_USIZE;
    return TY_USIZE;
  }
  if (cl == 15 && chkMatchLit(cp, 9, 95, 95, 109, 115, 95, 112, 114, 111, 112, 0, 9) && chkMatchLit(cp + 9, 6, 95, 99, 111, 117, 110, 116, 0, 0, 0, 0, 6)) {
    node.resolvedIdx = -44;
    node.resolvedType = TY_I32;
    return TY_I32;
  }
  // volatileLoad<T>(addr) -> -60
  if (cl == 12 && chkMatchLit(cp, 10, 118, 111, 108, 97, 116, 105, 108, 101, 76, 111, 10) && chkMatchLit(cp + 10, 2, 97, 100, 0, 0, 0, 0, 0, 0, 0, 0, 2)) {
    let ty = resolveTypeNode(ctx, node.extra) if node.extra != 0 else TY_I32;
    if (node.extra == 0 && node.firstChild != 0) {
      let pTy = changetype<AstNode>(node.firstChild).resolvedType;
      if (isPtrType(pTy)) ty = ptrElemType(pTy);
    }
    let physTy = unwrapPhysicalType(ctx, ty);
    if (node.extra != 0) changetype<AstNode>(node.extra).resolvedType = physTy;
    node.resolvedIdx = -60;
    node.resolvedType = physTy;
    return ty;
  }
  // volatileStore<T>(addr, val) -> -61
  if (cl == 13 && chkMatchLit(cp, 10, 118, 111, 108, 97, 116, 105, 108, 101, 83, 116, 10) && chkMatchLit(cp + 10, 3, 111, 114, 101, 0, 0, 0, 0, 0, 0, 0, 3)) {
    let ty = resolveTypeNode(ctx, node.extra) if node.extra != 0 else TY_I32;
    if (node.extra == 0 && node.firstChild != 0) {
      let pTy = changetype<AstNode>(node.firstChild).resolvedType;
      if (isPtrType(pTy)) ty = ptrElemType(pTy);
    }
    if (node.extra != 0) changetype<AstNode>(node.extra).resolvedType = unwrapPhysicalType(ctx, ty);
    node.resolvedIdx = -61;
    node.resolvedType = TY_VOID;
    return TY_VOID;
  }
  // ioBarrier() -> -62
  if (chkMatchLit(cp, cl, 105, 111, 66, 97, 114, 114, 105, 101, 114, 0, 9)) {
    node.resolvedIdx = -62;
    node.resolvedType = TY_VOID;
    return TY_VOID;
  }
  // inb(port) -> -63
  if (chkMatchLit(cp, cl, 105, 110, 98, 0, 0, 0, 0, 0, 0, 0, 3)) {
    node.resolvedIdx = -63;
    node.resolvedType = TY_U8;
    return TY_U8;
  }
  // outb(port, val) -> -64
  if (chkMatchLit(cp, cl, 111, 117, 116, 98, 0, 0, 0, 0, 0, 0, 4)) {
    node.resolvedIdx = -64;
    node.resolvedType = TY_VOID;
    return TY_VOID;
  }
  // cli() -> -65
  if (chkMatchLit(cp, cl, 99, 108, 105, 0, 0, 0, 0, 0, 0, 0, 3)) {
    node.resolvedIdx = -65;
    node.resolvedType = TY_VOID;
    return TY_VOID;
  }
  // sti() -> -66
  if (chkMatchLit(cp, cl, 115, 116, 105, 0, 0, 0, 0, 0, 0, 0, 3)) {
    node.resolvedIdx = -66;
    node.resolvedType = TY_VOID;
    return TY_VOID;
  }
  // hlt() -> -67
  if (chkMatchLit(cp, cl, 104, 108, 116, 0, 0, 0, 0, 0, 0, 0, 3)) {
    node.resolvedIdx = -67;
    node.resolvedType = TY_VOID;
    return TY_VOID;
  }
  // readCr3() -> -68
  if (chkMatchLit(cp, cl, 114, 101, 97, 100, 67, 114, 51, 0, 0, 0, 7)) {
    node.resolvedIdx = -68;
    node.resolvedType = TY_I64;
    return TY_I64;
  }
  // writeCr3(val) -> -69
  if (chkMatchLit(cp, cl, 119, 114, 105, 116, 101, 67, 114, 51, 0, 0, 8)) {
    node.resolvedIdx = -69;
    node.resolvedType = TY_VOID;
    return TY_VOID;
  }
  // invlpg(addr) -> -70
  if (chkMatchLit(cp, cl, 105, 110, 118, 108, 112, 103, 0, 0, 0, 0, 6)) {
    node.resolvedIdx = -70;
    node.resolvedType = TY_VOID;
    return TY_VOID;
  }
  // rdmsr(msr) -> -71
  if (chkMatchLit(cp, cl, 114, 100, 109, 115, 114, 0, 0, 0, 0, 0, 5)) {
    node.resolvedIdx = -71;
    node.resolvedType = TY_I64;
    return TY_I64;
  }
  // wrmsr(msr, val) -> -72
  if (chkMatchLit(cp, cl, 119, 114, 109, 115, 114, 0, 0, 0, 0, 0, 5)) {
    node.resolvedIdx = -72;
    node.resolvedType = TY_VOID;
    return TY_VOID;
  }
  // rdtsc() -> -73
  if (chkMatchLit(cp, cl, 114, 100, 116, 115, 99, 0, 0, 0, 0, 0, 5)) {
    node.resolvedIdx = -73;
    node.resolvedType = TY_I64;
    return TY_I64;
  }
  // lidt(ptr) -> -74
  if (chkMatchLit(cp, cl, 108, 105, 100, 116, 0, 0, 0, 0, 0, 0, 4)) {
    node.resolvedIdx = -74;
    node.resolvedType = TY_VOID;
    return TY_VOID;
  }
  // lgdt(ptr) -> -75
  if (chkMatchLit(cp, cl, 108, 103, 100, 116, 0, 0, 0, 0, 0, 0, 4)) {
    node.resolvedIdx = -75;
    node.resolvedType = TY_VOID;
    return TY_VOID;
  }
  // setBasepri(prio) -> -77
  if (chkMatchLit(cp, cl, 115, 101, 116, 66, 97, 115, 101, 112, 114, 105, 10)) {
    node.resolvedIdx = -77;
    node.resolvedType = TY_VOID;
    return TY_VOID;
  }
  // intTrigger(vec) -> -78
  if (chkMatchLit(cp, cl, 105, 110, 116, 84, 114, 105, 103, 103, 101, 114, 10)) {
    node.resolvedIdx = -78;
    node.resolvedType = TY_VOID;
    return TY_VOID;
  }
  // ltr(sel) -> -79
  if (chkMatchLit(cp, cl, 108, 116, 114, 0, 0, 0, 0, 0, 0, 0, 3)) {
    node.resolvedIdx = -79;
    node.resolvedType = TY_VOID;
    return TY_VOID;
  }
  // inl(port) -> -80
  if (chkMatchLit(cp, cl, 105, 110, 108, 0, 0, 0, 0, 0, 0, 0, 3)) {
    node.resolvedIdx = -80;
    node.resolvedType = TY_I32;
    return TY_I32;
  }
  // outl(port, val) -> -81
  if (chkMatchLit(cp, cl, 111, 117, 116, 108, 0, 0, 0, 0, 0, 0, 4)) {
    node.resolvedIdx = -81;
    node.resolvedType = TY_VOID;
    return TY_VOID;
  }
  // readCr2() -> -82
  if (chkMatchLit(cp, cl, 114, 101, 97, 100, 67, 114, 50, 0, 0, 0, 7)) {
    node.resolvedIdx = -82;
    node.resolvedType = TY_I64;
    return TY_I64;
  }
  // inw(port) -> -83
  if (chkMatchLit(cp, cl, 105, 110, 119, 0, 0, 0, 0, 0, 0, 0, 3)) {
    node.resolvedIdx = -83;
    node.resolvedType = TY_I32;
    return TY_I32;
  }
  // outw(port, val) -> -84
  if (chkMatchLit(cp, cl, 111, 117, 116, 119, 0, 0, 0, 0, 0, 0, 4)) {
    node.resolvedIdx = -84;
    node.resolvedType = TY_VOID;
    return TY_VOID;
  }
  // syscall(nr, ...) -> -85
  if (chkMatchLit(cp, cl, 115, 121, 115, 99, 97, 108, 108, 0, 0, 0, 7)) {
    node.resolvedIdx = -85;
    node.resolvedType = TY_I64;
    return TY_I64;
  }
  // targetMode() -> -86
  if (chkMatchLit(cp, cl, 116, 97, 114, 103, 101, 116, 77, 111, 100, 101, 10)) {
    node.resolvedIdx = -86;
    node.resolvedType = TY_I32;
    return TY_I32;
  }
  // callPtr(fnPtr, a0..a5) -> -87
  if (chkMatchLit(cp, cl, 99, 97, 108, 108, 80, 116, 114, 0, 0, 0, 7)) {
    node.resolvedIdx = -87;
    node.resolvedType = TY_I64;
    return TY_I64;
  }
  // embedBytes("path") -> -88
  if (chkMatchLit(cp, cl, 101, 109, 98, 101, 100, 66, 121, 116, 101, 115, 10)) {
    node.resolvedIdx = -88;
    node.resolvedType = TY_USIZE;
    return TY_USIZE;
  }
  return -1;
}

@unsafe
function checkExpr(ctx: CheckContext, exprPtr: usize): i32 {
  if (exprPtr == 0) return TY_VOID;
  let node = changetype<AstNode>(exprPtr);
  let k = node.kind;

  if (k == NK_INT) {
    let maxU32: i64 = ((1 as i64) << (32 as i64)) - (1 as i64);
    let minI32: i64 = (0 as i64) - ((1 as i64) << (31 as i64));
    if ((node.intVal64 as i32) == node.intVal && (node.intVal64 > maxU32 || node.intVal64 < minI32)) {
      node.resolvedType = TY_I64;
      return TY_I64;
    }
    node.resolvedType = TY_I32;
    return TY_I32;
  }
  if (k == NK_FLOAT) {
    node.resolvedType = TY_F64;
    return TY_F64;
  }
  if (k == NK_BOOL) {
    node.resolvedType = TY_BOOL;
    return TY_BOOL;
  }
  if (k == NK_STR) {
    let offset = 1024 + ctx.dataLen;
    let sPtr = alloc(32);
    let s = changetype<StrEntry>(sPtr);
    s.ptr = node.namePtr;
    s.len = node.nameLen;
    s.offset = offset;
    if (ctx.lastStr == 0) {
      ctx.firstStr = sPtr;
    } else {
      changetype<StrEntry>(ctx.lastStr).next = sPtr;
    }
    ctx.lastStr = sPtr;
    ctx.dataLen += node.nameLen + 1; // null-terminated
    node.resolvedIdx = offset;
    node.resolvedType = TY_STR;
    return TY_STR;
  }
  if (k == NK_IDENT) {
    let lPtr = findLocal(ctx, node.namePtr, node.nameLen);
    if (lPtr != 0) {
      let l = changetype<LocalInfo>(lPtr);
      if (ctx.isSsa != 0 && l.defBlock >= 0 && ctx.domPtr != 0 && ctx.curBlock >= 0 && ctx.domWords > 0) {
        let wordIdx: i32 = l.defBlock >> 5;
        let bitIdx: i32 = l.defBlock & 31;
        let domWord: i32 = load<i32>(ctx.domPtr + (((ctx.curBlock * ctx.domWords + wordIdx) * 4) as usize));
        if ((domWord & (1 << bitIdx)) == 0) {
          checkErrorCode(node, CERR_SSA_DOM, 0, 0);
        }
      }
      if (l.initialized == 0) {
        checkError(node);
      }
      node.resolvedIdx = l.localIdx;
      node.resolvedType = unwrapPhysicalType(ctx, l.typeId);
      return l.typeId;
    }
    let gPtr = findGlobal(ctx, node.namePtr, node.nameLen);
    if (gPtr != 0) {
      let g = changetype<GlobalInfo>(gPtr);
      node.resolvedIdx = -(g.globalIdx + 1);
      node.resolvedType = unwrapPhysicalType(ctx, g.typeId);
      return g.typeId;
    }
    if (node.nameLen >= 5 && load<u8>(node.namePtr) == 95 && load<u8>(node.namePtr + 1) == 108 && load<u8>(node.namePtr + 2) == 97 && load<u8>(node.namePtr + 3) == 109 && load<u8>(node.namePtr + 4) == 95) {
      let fnRefPtr = findFn(ctx, node.namePtr, node.nameLen);
      if (fnRefPtr != 0) {
        node.kind = NK_INT;
        node.intVal = changetype<FnInfo>(fnRefPtr).wasmIdx;
        node.intVal64 = node.intVal as i64;
        node.resolvedType = TY_USIZE;
        return TY_USIZE;
      }
    }
    if (ctx.inSymBlock != 0) {
      node.resolvedType = TY_F64;
      return TY_F64;
    }
    checkErrorCode(node, CERR_UNDEFINED_IDENT, 0, 0);
    return TY_I32;
  }
  if (k == NK_IS) {
    let lt = unwrapNewtype(ctx, checkExpr(ctx, node.left));
    let rt = unwrapNewtype(ctx, resolveTypeNode(ctx, node.typeNode));
    let ul = ptrElemType(lt);
    let ur = ptrElemType(rt);
    let ok = ul == ur;
    if (!ok && isStructId(ul) && isStructId(ur)) {
      let stP = findStructById(ctx, ul - TY_STRUCT_BASE);
      if (stP != 0) {
        let dP = changetype<StructInfo>(stP).nodePtr;
        if (dP != 0) {
          let dn = changetype<AstNode>(dP);
          let tStP = findStructById(ctx, ur - TY_STRUCT_BASE);
          if (tStP != 0) {
            let tNamePtr = changetype<StructInfo>(tStP).namePtr;
            let tNameLen = changetype<StructInfo>(tStP).nameLen;
            if (dn.typeNode != 0) {
              let mn = changetype<AstNode>(dn.typeNode);
              if (sliceEq(mn.namePtr, mn.nameLen, tNamePtr, tNameLen)) ok = true;
            }
            if (!ok && dn.left != 0) {
              let bn = changetype<AstNode>(dn.left);
              if (sliceEq(bn.namePtr, bn.nameLen, tNamePtr, tNameLen)) ok = true;
            }
          }
        }
      }
    }
    node.intVal = 1 if ok else 0;
    node.resolvedType = TY_BOOL;
    return TY_BOOL;
  }
  if (k == NK_UNARY) {
    let t = checkExpr(ctx, node.left);
    let ut = unwrapNewtype(ctx, t);
    if (node.op == 999) {
      if (!isStructId(ut)) {
        checkErrorCode(node, CERR_INVALID_OP, 0, t);
        node.resolvedType = TY_I32;
        return TY_I32;
      }
      let stInfo = findStructById(ctx, ut - TY_STRUCT_BASE);
      if (stInfo == 0) {
        checkErrorCode(node, CERR_INVALID_OP, 0, t);
        node.resolvedType = TY_I32;
        return TY_I32;
      }
      let vf: usize = 0;
      let fCur = changetype<StructInfo>(stInfo).firstField;
      while (fCur != 0) {
        let fi = changetype<FieldInfo>(fCur);
        if (fi.nameLen == 3 && chkMatchLit(fi.namePtr, 3, 118, 97, 108, 0, 0, 0, 0, 0, 0, 0, 3)) { vf = fCur; break; }
        fCur = fi.next;
      }
      if (vf == 0) {
        checkErrorCode(node, CERR_INVALID_OP, 0, t);
        node.resolvedType = TY_I32;
        return TY_I32;
      }
      let fInfo = changetype<FieldInfo>(vf);
      node.resolvedIdx = fInfo.offset;
      node.resolvedType = unwrapPhysicalType(ctx, fInfo.typeId);
      node.intVal = 0;
      let retUt = unwrapNewtype(ctx, ctx.curRetType);
      if (retUt != ut && isStructId(retUt)) {
        let retSt = findStructById(ctx, retUt - TY_STRUCT_BASE);
        if (retSt != 0) {
          let srcErrOff: i32 = 65535;
          let fc1 = changetype<StructInfo>(stInfo).firstField;
          while (fc1 != 0) {
            let fi1 = changetype<FieldInfo>(fc1);
            if (fi1.nameLen == 3 && chkMatchLit(fi1.namePtr, 3, 101, 114, 114, 0, 0, 0, 0, 0, 0, 0, 3)) { srcErrOff = fi1.offset; break; }
            fc1 = fi1.next;
          }
          let dstErrOff: i32 = 65535;
          let fc2 = changetype<StructInfo>(retSt).firstField;
          while (fc2 != 0) {
            let fi2 = changetype<FieldInfo>(fc2);
            if (fi2.nameLen == 3 && chkMatchLit(fi2.namePtr, 3, 101, 114, 114, 0, 0, 0, 0, 0, 0, 0, 3)) { dstErrOff = fi2.offset; break; }
            fc2 = fi2.next;
          }
          let rSize: i32 = changetype<StructInfo>(retSt).size;
          node.intVal = 1;
          node.intVal64 = ((rSize as i64) << 32) | (((srcErrOff & 65535) as i64) << 16) | ((dstErrOff & 65535) as i64);
        }
      }
      return fInfo.typeId;
    }
    if (node.op == TK_STAR) {
      if (!isPtrType(ut) && !isStructId(ut)) {
        checkErrorCode(node, CERR_INVALID_OP, 0, t);
      }
      let derefTy = ptrElemType( ut if isNewtypeId(t) else t);
      node.resolvedType = unwrapPhysicalType(ctx, derefTy);
      return derefTy;
    }
    if (node.op == TK_AMP) {
      let target = changetype<AstNode>(node.left);
      if (target.kind == NK_IDENT) {
        let lp = findLocal(ctx, target.namePtr, target.nameLen);
        if (lp != 0) changetype<LocalInfo>(lp).initialized = 1;
      }
      if (target.kind == NK_INDEX) {
        let elemSize = target.resolvedIdx if target.resolvedIdx > 0 else 4;
        let offsetExpr = target.right;
        if (elemSize != 1) {
          let mulPtr = newNode(NK_BINARY, node.line, node.col);
          let mul = changetype<AstNode>(mulPtr);
          mul.op = TK_STAR;
          mul.left = target.right;
          let szPtr = newNode(NK_INT, node.line, node.col);
          let sz = changetype<AstNode>(szPtr);
          sz.intVal = elemSize;
          sz.intVal64 = elemSize as i64;
          sz.resolvedType = TY_I32;
          mul.right = szPtr;
          mul.intVal = TY_I32;
          mul.resolvedType = TY_I32;
          offsetExpr = mulPtr;
        }
        node.kind = NK_BINARY;
        node.op = TK_PLUS;
        node.left = target.left;
        node.right = offsetExpr;
        node.intVal = TY_USIZE;
        let ptrTy = makePtrType(target.resolvedType);
        node.resolvedType = ptrTy;
        return ptrTy;
      }
      if (target.kind == NK_MEMBER) {
        let offPtr = newNode(NK_INT, node.line, node.col);
        let off = changetype<AstNode>(offPtr);
        off.intVal = target.resolvedIdx;
        off.intVal64 = target.resolvedIdx as i64;
        off.resolvedType = TY_I32;
        node.kind = NK_BINARY;
        node.op = TK_PLUS;
        node.left = target.left;
        node.right = offPtr;
        node.intVal = TY_USIZE;
        let ptrTy = makePtrType(target.resolvedType);
        node.resolvedType = ptrTy;
        return ptrTy;
      }
      checkError(node);
      return TY_USIZE;
    }
    if (node.op == TK_TILDE) {
      if (isFloatType(ut) || ut == TY_VOID || ut == TY_STR || isStructId(ut) || isTypedPtr(ut)) {
        checkErrorCode(node, CERR_INVALID_OP, 0, t);
      }
    } else if (node.op == TK_MINUS) {
      if (isStructId(ut)) {
        let stPtr = findStructById(ctx, ut - TY_STRUCT_BASE);
        if (stPtr != 0) {
          let stInfo = changetype<StructInfo>(stPtr);
          let opNameLen = stInfo.nameLen + 7;
          let opBuf = alloc(opNameLen + 1);
          for (let i = 0; i < stInfo.nameLen; i++) {
            store<u8>(opBuf + (i as usize), load<u8>(stInfo.namePtr + (i as usize)));
          }
          let sfx = opBuf + (stInfo.nameLen as usize);
          store<u8>(sfx + 0, 95); store<u8>(sfx + 1, 95); // "__"
          store<u8>(sfx + 2, 111); store<u8>(sfx + 3, 112); // "op"
          store<u8>(sfx + 4, 78); store<u8>(sfx + 5, 101); store<u8>(sfx + 6, 103); // "Neg"
          let fnPtr = findFn(ctx, opBuf, opNameLen);
          if (fnPtr != 0) {
            let fnInfo = changetype<FnInfo>(fnPtr);
            let idPtr = newNode(NK_IDENT, node.line, node.col);
            let idNode = changetype<AstNode>(idPtr);
            idNode.namePtr = fnInfo.namePtr;
            idNode.nameLen = fnInfo.nameLen;
            let argPtr = node.left;
            changetype<AstNode>(argPtr).next = 0;
            node.kind = NK_CALL;
            node.left = idPtr;
            node.right = 0;
            node.firstChild = argPtr;
            node.resolvedIdx = fnInfo.wasmIdx;
            node.resolvedType = unwrapPhysicalType(ctx, fnInfo.retType);
            return fnInfo.retType;
          }
        }
        checkErrorCode(node, CERR_INVALID_OP, 0, t);
      } else if (ut == TY_VOID || ut == TY_BOOL || ut == TY_STR || isPtrType(ut)) {
        checkErrorCode(node, CERR_INVALID_OP, 0, t);
      } else if (isLowpFloat(ut)) {
        node.left = wrapCastNode(node.left, ut, TY_F32);
        node.resolvedType = TY_F32;
        return TY_F32;
      } else if (!isNewtypeId(t) && node.left != 0 && changetype<AstNode>(node.left).kind == NK_INT) {
        let inner = changetype<AstNode>(node.left);
        let iv64: i64 = inner.intVal64 if (inner.intVal64 as i32) == inner.intVal else (inner.intVal as i64);
        let neg64: i64 = (0 as i64) - iv64;
        node.kind = NK_INT;
        node.intVal = neg64 as i32;
        node.intVal64 = neg64;
        node.left = 0;
        let maxU32: i64 = ((1 as i64) << (32 as i64)) - (1 as i64);
        let minI32: i64 = (0 as i64) - ((1 as i64) << (31 as i64));
        if (neg64 > maxU32 || neg64 < minI32) {
          node.resolvedType = TY_I64;
          return TY_I64;
        }
        node.resolvedType = TY_I32;
        return TY_I32;
      }
    } else if (node.op == TK_BANG) {
      if (ut == TY_VOID) {
        checkErrorCode(node, CERR_INVALID_OP, 0, t);
      }
    }
    node.resolvedType = unwrapPhysicalType(ctx, t);
    return t;
  }
  if (k == NK_BINARY) {
    let lt = checkExpr(ctx, node.left);
    let rt = checkExpr(ctx, node.right);
    let ult = unwrapNewtype(ctx, lt);
    let urt = unwrapNewtype(ctx, rt);
    let op = node.op;
    // C++ / MATLAB struct operator overloading: `StructName__opAdd/Sub/Mul/Div/MatMul(lhs, rhs)`
    if (isStructId(ult) && (op == TK_PLUS || op == TK_MINUS || op == TK_STAR || op == TK_SLASH || op == TK_AT)) {
      let stPtr = findStructById(ctx, ult - TY_STRUCT_BASE);
      if (stPtr != 0) {
        let stInfo = changetype<StructInfo>(stPtr);
        let sfxLen: i32 = 10 if op == TK_AT else 7;
        let opNameLen = stInfo.nameLen + sfxLen;
        let opBuf = alloc(opNameLen + 1);
        for (let i = 0; i < stInfo.nameLen; i++) {
          store<u8>(opBuf + (i as usize), load<u8>(stInfo.namePtr + (i as usize)));
        }
        let sfx = opBuf + (stInfo.nameLen as usize);
        store<u8>(sfx + 0, 95); store<u8>(sfx + 1, 95); // "__"
        store<u8>(sfx + 2, 111); store<u8>(sfx + 3, 112); // "op"
        if (op == TK_PLUS) {
          store<u8>(sfx + 4, 65); store<u8>(sfx + 5, 100); store<u8>(sfx + 6, 100); // "Add"
        } else if (op == TK_MINUS) {
          store<u8>(sfx + 4, 83); store<u8>(sfx + 5, 117); store<u8>(sfx + 6, 98); // "Sub"
        } else if (op == TK_STAR) {
          store<u8>(sfx + 4, 77); store<u8>(sfx + 5, 117); store<u8>(sfx + 6, 108); // "Mul"
        } else if (op == TK_AT) {
          store<u8>(sfx + 4, 77); store<u8>(sfx + 5, 97); store<u8>(sfx + 6, 116); // "Mat"
          store<u8>(sfx + 7, 77); store<u8>(sfx + 8, 117); store<u8>(sfx + 9, 108); // "Mul"
        } else {
          store<u8>(sfx + 4, 68); store<u8>(sfx + 5, 105); store<u8>(sfx + 6, 118); // "Div"
        }
        let fnPtr = findFn(ctx, opBuf, opNameLen);
        if (fnPtr != 0) {
          let fnInfo = changetype<FnInfo>(fnPtr);
          let idPtr = newNode(NK_IDENT, node.line, node.col);
          let idNode = changetype<AstNode>(idPtr);
          idNode.namePtr = fnInfo.namePtr;
          idNode.nameLen = fnInfo.nameLen;
          let lhsPtr = node.left;
          let rhsPtr = node.right;
          changetype<AstNode>(lhsPtr).next = rhsPtr;
          changetype<AstNode>(rhsPtr).next = 0;
          node.kind = NK_CALL;
          node.left = idPtr;
          node.right = 0;
          node.firstChild = lhsPtr;
          node.resolvedIdx = fnInfo.wasmIdx;
          node.resolvedType = unwrapPhysicalType(ctx, fnInfo.retType);
          return fnInfo.retType;
        }
      }
    }
    let isCmp: bool = (
      op == TK_EQEQ ||
      op == TK_NEQ ||
      op == TK_LT ||
      op == TK_LTE ||
      op == TK_GT ||
      op == TK_GTE
    );
    let isLog: bool = op == TK_ANDAND || op == TK_OROR;
    if (ult == TY_VOID || urt == TY_VOID) {
      checkErrorCode(node, CERR_TYPE_MISMATCH, urt if ult == TY_VOID else ult, TY_VOID);
    } else if (isNewtypeId(lt) && isNewtypeId(rt) && !isCompatibleType(ctx, lt, rt)) {
      checkErrorCode(node, CERR_TYPE_MISMATCH, lt, rt);
    } else if (!isCmp && !isLog) {
      if (ult == TY_STR || urt == TY_STR) {
        checkErrorCode(node, CERR_INVALID_OP, 0, TY_STR);
      } else if (ult == TY_BOOL || urt == TY_BOOL) {
        checkErrorCode(node, CERR_INVALID_OP, 0, TY_BOOL);
      } else if (isStructId(ult) || isStructId(urt)) {
        checkErrorCode(node, CERR_TYPE_MISMATCH, lt, rt);
      } else if (isTypedPtr(urt) && !isPtrType(ult)) {
        checkErrorCode(node, CERR_TYPE_MISMATCH, lt, rt);
      } else if (isTypedPtr(ult) && (op != TK_PLUS && op != TK_MINUS)) {
        checkErrorCode(node, CERR_INVALID_OP, 0, ult);
      } else if (isTypedPtr(ult) && op == TK_PLUS && isTypedPtr(urt)) {
        checkErrorCode(node, CERR_INVALID_OP, 0, ult);
      } else if (!isPtrType(ult) && urt == TY_USIZE) {
        checkErrorCode(node, CERR_TYPE_MISMATCH, lt, rt);
      }
      if (
        (op == TK_SLASH || op == TK_PERCENT) &&
        changetype<AstNode>(node.right).kind == NK_INT &&
        changetype<AstNode>(node.right).intVal == 0 &&
        ((changetype<AstNode>(node.right).intVal64 as i32) != 0 || changetype<AstNode>(node.right).intVal64 == (0 as i64))
      ) {
        checkErrorCode(node, CERR_INVALID_OP, 0, ult);
      }
      if (op == TK_SHL || op == TK_SHR) {
        let rNode = changetype<AstNode>(node.right);
        let maxBits: i32 = 64 if (ult == TY_I64 || ult == TY_U64) else 32;
        if (rNode.kind == NK_INT) {
          let rVal64: i64 = rNode.intVal64 if (rNode.intVal64 as i32) == rNode.intVal else (rNode.intVal as i64);
          if (rVal64 < (0 as i64) || rVal64 >= (maxBits as i64)) {
            checkErrorCode(node, CERR_INVALID_OP, 0, ult);
          }
        } else if (rNode.kind == NK_UNARY && rNode.op == TK_MINUS && rNode.left != 0) {
          let inner = changetype<AstNode>(rNode.left);
          if (inner.kind == NK_INT && inner.intVal > 0) {
            checkErrorCode(node, CERR_INVALID_OP, 0, ult);
          }
        }
      }
    } else if (isCmp) {
      if (ult == TY_STR || urt == TY_STR) {
        if ((ult == TY_STR && urt != TY_STR && !isPtrType(urt)) || (urt == TY_STR && ult != TY_STR && !isPtrType(ult))) {
          checkErrorCode(node, CERR_TYPE_MISMATCH, lt, rt);
        } else if (op != TK_EQEQ && op != TK_NEQ) {
          checkErrorCode(node, CERR_INVALID_OP, 0, TY_STR);
        }
      } else if ((isTypedPtr(ult) && !isPtrType(urt)) || (!isPtrType(ult) && isTypedPtr(urt))) {
        let rN = changetype<AstNode>(node.right);
        let lN = changetype<AstNode>(node.left);
        let isNullLit = (
          (isTypedPtr(ult) && rN.kind == NK_INT && rN.intVal == 0 && ((rN.intVal64 as i32) != 0 || rN.intVal64 == (0 as i64))) ||
          (isTypedPtr(urt) && lN.kind == NK_INT && lN.intVal == 0 && ((lN.intVal64 as i32) != 0 || lN.intVal64 == (0 as i64)))
        );
        if (!isNullLit || (op != TK_EQEQ && op != TK_NEQ)) {
          checkErrorCode(node, CERR_TYPE_MISMATCH, lt, rt);
        }
      } else if ((isStructId(ult) || isStructId(urt)) && (op != TK_EQEQ && op != TK_NEQ)) {
        checkErrorCode(node, CERR_INVALID_OP, 0, lt if isStructId(ult) else rt);
      }
    }
    let opTy = unwrapPhysicalType(ctx, ult);
    if (isLowpFloat(ult) || isLowpFloat(urt)) {
      let targetF: i32 = TY_F64 if (ult == TY_F64 || urt == TY_F64) else TY_F32;
      if (isLowpFloat(ult)) {
        node.left = wrapCastNode(node.left, ult, targetF);
        ult = targetF;
      }
      if (isLowpFloat(urt)) {
        node.right = wrapCastNode(node.right, urt, targetF);
        urt = targetF;
      }
      opTy = targetF;
    } else if (ult == TY_F64 || urt == TY_F64) opTy = TY_F64;
    else if (ult == TY_F32 || urt == TY_F32) opTy = TY_F32;
    else if (ult == TY_U64 || urt == TY_U64) opTy = TY_U64;
    else if (ult == TY_I64 || urt == TY_I64) opTy = TY_I64;
    if (opTy == TY_I64 || opTy == TY_U64) {
      let lNode = changetype<AstNode>(node.left);
      let rNode = changetype<AstNode>(node.right);
      if (lNode.kind == NK_INT && lNode.resolvedType != TY_I64 && lNode.resolvedType != TY_U64) {
        lNode.resolvedType = opTy;
      }
      if (rNode.kind == NK_INT && rNode.resolvedType != TY_I64 && rNode.resolvedType != TY_U64) {
        rNode.resolvedType = opTy;
      }
    }
    if (
      isFloatType(opTy) &&
      (op == TK_AMP || op == TK_PIPE || op == TK_CARET || op == TK_SHL || op == TK_SHR || op == TK_PERCENT)
    ) {
      checkErrorCode(node, CERR_INVALID_OP, 0, opTy);
    }
    node.intVal = opTy;
    if (
      op == TK_EQEQ ||
      op == TK_NEQ ||
      op == TK_LT ||
      op == TK_LTE ||
      op == TK_GT ||
      op == TK_GTE ||
      op == TK_ANDAND ||
      op == TK_OROR
    ) {
      node.resolvedType = TY_BOOL;
      return TY_BOOL;
    }
    node.resolvedType = opTy;
    if (lt == rt && isNewtypeId(lt)) return lt;
    return opTy;
  }
  if (k == NK_BLOCK) {
    ctx.scopeDepth += 1;
    let c = node.firstChild;
    let lastTy: i32 = TY_VOID;
    while (c != 0) {
      let nxt = changetype<AstNode>(c).next;
      if (nxt == 0) {
        lastTy = checkExpr(ctx, c);
      } else {
        checkStmt(ctx, c);
      }
      c = nxt;
    }
    popScopeLocals(ctx, ctx.scopeDepth);
    ctx.scopeDepth -= 1;
    node.resolvedType = lastTy;
    return lastTy;
  }
  if (k == NK_TERNARY) {
    let condTy = unwrapNewtype(ctx, checkExpr(ctx, node.left));
    if (condTy == TY_VOID || condTy == TY_STR || isStructId(condTy)) {
      checkErrorCode(changetype<AstNode>(node.left), CERR_TYPE_MISMATCH, TY_BOOL, condTy);
    }
    let tt = checkExpr(ctx, node.right);
    let et = checkExpr(ctx, node.extra);
    if (
      tt == TY_I32 &&
      (isStructId(unwrapNewtype(ctx, et)) || isPtrType(unwrapNewtype(ctx, et))) &&
      changetype<AstNode>(node.right).kind == NK_INT &&
      changetype<AstNode>(node.right).intVal == 0 &&
      ((changetype<AstNode>(node.right).intVal64 as i32) != 0 || changetype<AstNode>(node.right).intVal64 == (0 as i64))
    ) {
      tt = et;
    } else if (
      et == TY_I32 &&
      (isStructId(unwrapNewtype(ctx, tt)) || isPtrType(unwrapNewtype(ctx, tt))) &&
      changetype<AstNode>(node.extra).kind == NK_INT &&
      changetype<AstNode>(node.extra).intVal == 0 &&
      ((changetype<AstNode>(node.extra).intVal64 as i32) != 0 || changetype<AstNode>(node.extra).intVal64 == (0 as i64))
    ) {
      et = tt;
    } else if (!isCompatibleType(ctx, tt, et) && !isCompatibleType(ctx, et, tt)) {
      checkErrorCode(node, CERR_TYPE_MISMATCH, tt, et);
    }
    node.resolvedType = unwrapPhysicalType(ctx, tt);
    return tt;
  }
  if (k == NK_ASSIGN) {
    let lhsNode = changetype<AstNode>(node.left);
    let isDeref = lhsNode.kind == NK_UNARY && lhsNode.op == TK_STAR;
    if (ctx.inSymBlock == 0 && lhsNode.kind != NK_IDENT && lhsNode.kind != NK_MEMBER && lhsNode.kind != NK_INDEX && !isDeref) {
      checkErrorCode(node, CERR_INVALID_ASSIGN, 0, 0);
    }
    if (ctx.isSsa != 0 && lhsNode.kind == NK_IDENT) {
      // SSA variables are single-assignment only
      checkErrorCode(lhsNode, CERR_SSA_REASSIGN, 0, 0);
    }
    if (lhsNode.kind == NK_IDENT) {
      let lp = findLocal(ctx, lhsNode.namePtr, lhsNode.nameLen);
      if (lp != 0) changetype<LocalInfo>(lp).initialized = 1;
    }
    let lt = checkExpr(ctx, node.left);
    let rt = checkExpr(ctx, node.right);
    if (ctx.inSymBlock == 0 && !isCompatibleType(ctx, lt, rt)) {
      checkErrorCode(node, CERR_TYPE_MISMATCH, lt, rt);
    } else {
      let uLt = unwrapNewtype(ctx, lt);
      let rNode = changetype<AstNode>(node.right);
      if ((uLt == TY_I64 || uLt == TY_U64) && rNode.kind == NK_INT) {
        rNode.resolvedType = unwrapPhysicalType(ctx, uLt);
      } else if (isLowpFloat(uLt) && rt != uLt && isFloatType(rt)) {
        node.right = wrapCastNode(node.right, unwrapPhysicalType(ctx, rt), uLt);
      } else if ((uLt == TY_F32 || uLt == TY_F64) && isLowpFloat(rt)) {
        node.right = wrapCastNode(node.right, unwrapPhysicalType(ctx, rt), uLt);
      }
    }
    node.resolvedType = unwrapPhysicalType(ctx, lt);
    return lt;
  }
  if (k == NK_CAST) {
    let srcTy = unwrapPhysicalType(ctx, checkExpr(ctx, node.left));
    let ty = resolveTypeNode(ctx, node.typeNode);
    let dstPhys = unwrapPhysicalType(ctx, ty);
    let lNode = changetype<AstNode>(node.left);
    if (lNode.kind == NK_INT && (dstPhys == TY_I64 || dstPhys == TY_U64)) {
      lNode.resolvedType = dstPhys;
      srcTy = dstPhys;
    }
    node.intVal = srcTy;
    node.resolvedType = dstPhys;
    return ty;
  }
  if (k == NK_MEMBER) {
    // Support EnumName.VariantName static global lookup
    if (changetype<AstNode>(node.left).kind == NK_IDENT) {
      let idNode = changetype<AstNode>(node.left);
      if (findLocal(ctx, idNode.namePtr, idNode.nameLen) == 0 && findGlobal(ctx, idNode.namePtr, idNode.nameLen) == 0) {
        let qLen = idNode.nameLen + 1 + node.nameLen;
        let qPtr = alloc(qLen + 1);
        let qi = 0;
        while (qi < idNode.nameLen) {
          store<u8>(qPtr + (qi as usize), load<u8>(idNode.namePtr + (qi as usize)));
          qi += 1;
        }
        store<u8>(qPtr + (idNode.nameLen as usize), 95); // '_'
        qi = 0;
        while (qi < node.nameLen) {
          store<u8>(qPtr + ((idNode.nameLen + 1 + qi) as usize), load<u8>(node.namePtr + (qi as usize)));
          qi += 1;
        }
        store<u8>(qPtr + (qLen as usize), 0);
        let gPtr = findGlobal(ctx, qPtr, qLen);
        if (gPtr != 0) {
          let g = changetype<GlobalInfo>(gPtr);
          node.kind = NK_IDENT;
          node.namePtr = qPtr;
          node.nameLen = qLen;
          node.left = 0;
          node.resolvedIdx = -(g.globalIdx + 1);
          node.resolvedType = unwrapPhysicalType(ctx, g.typeId);
          return g.typeId;
        }
      }
    }
    let targetTy = unwrapNewtype(ctx, checkExpr(ctx, node.left));
    // Check memory.grow
    if (changetype<AstNode>(node.left).kind == NK_IDENT) {
      let idNode = changetype<AstNode>(node.left);
      if (chkMatchLit(idNode.namePtr, idNode.nameLen, 109, 101, 109, 111, 114, 121, 0, 0, 0, 0, 6)) {
        node.resolvedType = TY_I32;
        node.resolvedIdx = -1;
        return TY_I32;
      }
    }
    if (ctx.inSymBlock != 0) {
      node.resolvedType = TY_F64;
      return TY_F64;
    }
    if (isTypedPtr(targetTy)) targetTy = unwrapNewtype(ctx, ptrElemType(targetTy));
    if (!isStructId(targetTy)) {
      checkErrorCode(node, CERR_NOT_A_STRUCT, 0, targetTy);
      return TY_I32;
    }
    let stPtr = findStructById(ctx, targetTy - TY_STRUCT_BASE);
    if (stPtr == 0) {
      checkErrorCode(node, CERR_NOT_A_STRUCT, 0, targetTy);
      return TY_I32;
    }
    let fPtr = changetype<StructInfo>(stPtr).firstField;
    while (fPtr != 0) {
      let f = changetype<FieldInfo>(fPtr);
      if (sliceEq(f.namePtr, f.nameLen, node.namePtr, node.nameLen)) {
        node.resolvedIdx = f.offset;
        node.resolvedType = f.typeId;
        if (changetype<StructInfo>(stPtr).isMmio != 0) node.extLen = 1;
        return f.nominalTypeId if f.nominalTypeId != 0 else f.typeId;
      }
      fPtr = f.next;
    }
    if (ctx.inSymBlock != 0) {
      node.resolvedType = TY_F64;
      return TY_F64;
    }
    checkErrorCode(node, CERR_UNDEFINED_IDENT, 0, 0);
    return TY_I32;
  }
  if (k == NK_INDEX) {
    let arrTy = unwrapNewtype(ctx, checkExpr(ctx, node.left));
    let idxTy = unwrapNewtype(ctx, checkExpr(ctx, node.right));
    if (isStructId(arrTy)) {
      let arrStPtr = findStructById(ctx, arrTy - TY_STRUCT_BASE);
      if (arrStPtr != 0) {
        let stInfo = changetype<StructInfo>(arrStPtr);
        let opNameLen = stInfo.nameLen + 9;
        let opBuf = alloc(opNameLen + 1);
        for (let oi = 0; oi < stInfo.nameLen; oi++) {
          store<u8>(opBuf + (oi as usize), load<u8>(stInfo.namePtr + (oi as usize)));
        }
        let sfx = opBuf + (stInfo.nameLen as usize);
        store<u8>(sfx + 0, 95); store<u8>(sfx + 1, 95); // "__"
        store<u8>(sfx + 2, 111); store<u8>(sfx + 3, 112); // "op"
        store<u8>(sfx + 4, 73); store<u8>(sfx + 5, 110); store<u8>(sfx + 6, 100); store<u8>(sfx + 7, 101); store<u8>(sfx + 8, 120); // "Index"
        let fnPtr = findFn(ctx, opBuf, opNameLen);
        if (fnPtr != 0) {
          let fnInfo = changetype<FnInfo>(fnPtr);
          let extraHead = node.firstChild;
          let ex = extraHead;
          while (ex != 0) {
            checkExpr(ctx, ex);
            ex = changetype<AstNode>(ex).next;
          }
          let idPtr = newNode(NK_IDENT, node.line, node.col);
          let idNode = changetype<AstNode>(idPtr);
          idNode.namePtr = fnInfo.namePtr;
          idNode.nameLen = fnInfo.nameLen;
          let basePtr = node.left;
          let idx0Ptr = node.right;
          changetype<AstNode>(basePtr).next = idx0Ptr;
          changetype<AstNode>(idx0Ptr).next = extraHead;
          node.kind = NK_CALL;
          node.left = idPtr;
          node.right = 0;
          node.firstChild = basePtr;
          node.resolvedIdx = fnInfo.wasmIdx;
          node.resolvedType = unwrapPhysicalType(ctx, fnInfo.retType);
          return fnInfo.retType;
        }
      }
      node.resolvedIdx = changetype<StructInfo>(arrStPtr).size if arrStPtr != 0 else 4;
      node.resolvedType = arrTy;
      return arrTy;
    }
    if (arrTy == TY_VOID || arrTy == TY_BOOL) {
      checkErrorCode(changetype<AstNode>(node.left), CERR_TYPE_MISMATCH, TY_USIZE, arrTy);
    }
    if (
      idxTy == TY_VOID ||
      idxTy == TY_STR ||
      idxTy == TY_BOOL ||
      idxTy == TY_F32 ||
      idxTy == TY_F64 ||
      isStructId(idxTy) ||
      isTypedPtr(idxTy)
    ) {
      checkErrorCode(changetype<AstNode>(node.right), CERR_TYPE_MISMATCH, TY_I32, idxTy);
    }
    // Infer element type from left's typeNode if ptr<T> or Slice<T>
    let elemTy = TY_I32;
    let lNode = changetype<AstNode>(node.left);
    if (lNode.kind == NK_IDENT) {
      let lp = findLocal(ctx, lNode.namePtr, lNode.nameLen);
      if (lp != 0) {
        let lt = unwrapNewtype(ctx, changetype<LocalInfo>(lp).typeId);
        if (lt == TY_U8) elemTy = TY_U8;
        else if (lt == TY_F64) elemTy = TY_F64;
      }
    }
    if (arrTy == TY_STR) elemTy = TY_U8;
    else if (arrTy == TY_F64) elemTy = TY_F64;
    else if (isStructId(arrTy)) {
      let arrStPtr = findStructById(ctx, arrTy - TY_STRUCT_BASE);
      node.resolvedIdx = changetype<StructInfo>(arrStPtr).size if arrStPtr != 0 else 4;
      node.resolvedType = arrTy;
      return arrTy;
    } else if (isPtrType(arrTy)) {
      elemTy = ptrElemType(arrTy);
    }
    node.resolvedIdx = typeByteSize(unwrapNewtype(ctx, elemTy));
    node.resolvedType = unwrapPhysicalType(ctx, elemTy);
    return elemTy;
  }
  if (k == NK_SLICE) {
    let arrTy = unwrapNewtype(ctx, checkExpr(ctx, node.left));
    let loPtr = node.right;
    let hiPtr = node.extra;
    if (loPtr != 0) {
      checkExpr(ctx, loPtr);
    } else {
      loPtr = newNode(NK_INT, node.line, node.col);
      changetype<AstNode>(loPtr).intVal = 0;
      changetype<AstNode>(loPtr).resolvedType = TY_I32;
    }
    if (hiPtr != 0) {
      checkExpr(ctx, hiPtr);
    } else {
      hiPtr = newNode(NK_INT, node.line, node.col);
      changetype<AstNode>(hiPtr).intVal = -1;
      changetype<AstNode>(hiPtr).resolvedType = TY_I32;
    }
    if (isStructId(arrTy)) {
      let arrStPtr = findStructById(ctx, arrTy - TY_STRUCT_BASE);
      if (arrStPtr != 0) {
        let stInfo = changetype<StructInfo>(arrStPtr);
        let opNameLen = stInfo.nameLen + 9;
        let opBuf = alloc(opNameLen + 1);
        for (let oi = 0; oi < stInfo.nameLen; oi++) {
          store<u8>(opBuf + (oi as usize), load<u8>(stInfo.namePtr + (oi as usize)));
        }
        let sfx = opBuf + (stInfo.nameLen as usize);
        store<u8>(sfx + 0, 95); store<u8>(sfx + 1, 95); // "__"
        store<u8>(sfx + 2, 111); store<u8>(sfx + 3, 112); // "op"
        store<u8>(sfx + 4, 83); store<u8>(sfx + 5, 108); store<u8>(sfx + 6, 105); store<u8>(sfx + 7, 99); store<u8>(sfx + 8, 101); // "Slice"
        let fnPtr = findFn(ctx, opBuf, opNameLen);
        if (fnPtr != 0) {
          let fnInfo = changetype<FnInfo>(fnPtr);
          let idPtr = newNode(NK_IDENT, node.line, node.col);
          let idNode = changetype<AstNode>(idPtr);
          idNode.namePtr = fnInfo.namePtr;
          idNode.nameLen = fnInfo.nameLen;
          let basePtr = node.left;
          changetype<AstNode>(basePtr).next = loPtr;
          changetype<AstNode>(loPtr).next = hiPtr;
          changetype<AstNode>(hiPtr).next = 0;
          node.kind = NK_CALL;
          node.left = idPtr;
          node.right = 0;
          node.extra = 0;
          node.firstChild = basePtr;
          node.resolvedIdx = fnInfo.wasmIdx;
          node.resolvedType = unwrapPhysicalType(ctx, fnInfo.retType);
          return fnInfo.retType;
        }
      }
    }
    if (isPtrType(arrTy) || arrTy == TY_STR) {
      let elemTy = ptrElemType(arrTy) if isPtrType(arrTy) else TY_U8;
      let elemSz = typeByteSize(unwrapNewtype(ctx, elemTy));
      let mulPtr = newNode(NK_BINARY, node.line, node.col);
      let mul = changetype<AstNode>(mulPtr);
      mul.op = TK_STAR;
      mul.left = loPtr;
      let szNode = newNode(NK_INT, node.line, node.col);
      changetype<AstNode>(szNode).intVal = elemSz;
      changetype<AstNode>(szNode).resolvedType = TY_I32;
      mul.right = szNode;
      mul.intVal = TY_I32;
      mul.resolvedType = TY_I32;
      node.kind = NK_BINARY;
      node.op = TK_PLUS;
      node.right = mulPtr;
      node.extra = 0;
      node.intVal = TY_USIZE;
      node.resolvedType = arrTy;
      return arrTy;
    }
    node.resolvedType = arrTy;
    return arrTy;
  }
  if (k == NK_ARRAY_LIT) {
    let cur = node.firstChild;
    let count: i32 = 0;
    let elemTy: i32 = TY_I32;
    while (cur != 0) {
      let t = checkExpr(ctx, cur);
      if (count == 0) elemTy = t;
      else if (!isCompatibleType(ctx, elemTy, t) && !isCompatibleType(ctx, t, elemTy)) {
        checkErrorCode(changetype<AstNode>(cur), CERR_TYPE_MISMATCH, elemTy, t);
      }
      count += 1;
      cur = changetype<AstNode>(cur).next;
    }
    let elemSz: i32 = 8 if unwrapNewtype(ctx, elemTy) == TY_F64 else 4;
    node.intVal = count;
    node.resolvedIdx = count * elemSz;
    node.resolvedType = TY_USIZE;
    return TY_USIZE;
  }
  if (k == NK_RECORD_LIT) {
    let stPtr: usize = 0;
    if (node.left != 0) {
      let typeIdent = changetype<AstNode>(node.left);
      stPtr = findStruct(ctx, typeIdent.namePtr, typeIdent.nameLen);
      if (stPtr == 0) {
        checkError(typeIdent);
        return TY_I32;
      }
      let st = changetype<StructInfo>(stPtr);
      if (ctx.inNoGc != 0 && st.isManaged != 0) {
        checkError(node);
        return TY_I32;
      }
      // Expand ...spread items into NK_PROP(field, base.field) for non-overridden fields
      let spPrev: usize = 0;
      let spCur = node.firstChild;
      while (spCur != 0) {
        let spN = changetype<AstNode>(spCur);
        let spNext = spN.next;
        if (spN.kind == NK_SPREAD && spN.left != 0) {
          let baseTy = checkExpr(ctx, spN.left);
          if (baseTy >= TY_STRUCT_BASE && baseTy < TY_PTR_TAG) {
            let bStPtr = findStructById(ctx, baseTy - TY_STRUCT_BASE);
            if (bStPtr != 0) {
              let bfPtr = changetype<StructInfo>(bStPtr).firstField;
              while (bfPtr != 0) {
                let bf = changetype<FieldInfo>(bfPtr);
                // Check if already present
                let exists = false;
                let chkP = node.firstChild;
                while (chkP != 0) {
                  let cpN = changetype<AstNode>(chkP);
                  if (cpN.kind == NK_PROP && sliceEq(cpN.namePtr, cpN.nameLen, bf.namePtr, bf.nameLen)) {
                    exists = true;
                    break;
                  }
                  chkP = cpN.next;
                }
                if (!exists) {
                  let np = newNode(NK_PROP, spN.line, spN.col);
                  let nn = changetype<AstNode>(np);
                  nn.namePtr = bf.namePtr;
                  nn.nameLen = bf.nameLen;
                  let memP = newNode(NK_MEMBER, spN.line, spN.col);
                  let memN = changetype<AstNode>(memP);
                  memN.left = spN.left;
                  memN.namePtr = bf.namePtr;
                  memN.nameLen = bf.nameLen;
                  nn.right = memP;
                  appendChild(exprPtr, np);
                }
                bfPtr = bf.next;
              }
            }
          }
          if (spPrev == 0) node.firstChild = spNext;
          else changetype<AstNode>(spPrev).next = spNext;
        } else {
          spPrev = spCur;
        }
        spCur = spNext;
      }
      // Deep-merge entity/metaclass defaults underneath literal overrides
      deepMergeProps(exprPtr, st.nodePtr);
      let pPtr = node.firstChild;
      while (pPtr != 0) {
        let prop = changetype<AstNode>(pPtr);
        if (prop.kind == NK_PROP) {
          let fPtr = st.firstField;
          while (fPtr != 0) {
            let f = changetype<FieldInfo>(fPtr);
            if (sliceEq(f.namePtr, f.nameLen, prop.namePtr, prop.nameLen)) {
              prop.resolvedIdx = f.offset;
              prop.resolvedType = f.typeId;
              break;
            }
            fPtr = f.next;
          }
          if (prop.right != 0) {
            checkExpr(ctx, prop.right);
          }
        }
        pPtr = prop.next;
      }
      node.resolvedIdx = (st.size + 7) & ~7;
      node.resolvedType = TY_STRUCT_BASE + st.id;
      return node.resolvedType;
    } else {
      // Anonymous JSONiq record `{ a: 1, b: 2.0 }`
      let newStPtr = alloc(64);
      let st = changetype<StructInfo>(newStPtr);
      st.id = ctx.structCount;
      ctx.structCount += 1;
      st.nodePtr = exprPtr;
      let offset = 0;
      let lastField: usize = 0;
      let pPtr = node.firstChild;
      while (pPtr != 0) {
        let prop = changetype<AstNode>(pPtr);
        if (prop.kind == NK_PROP) {
          let fTy = checkExpr(ctx, prop.right) if prop.right != 0 else TY_I32;
          if (prop.typeNode != 0) fTy = resolveTypeNode(ctx, prop.typeNode);
          let fSize = typeByteSize(unwrapNewtype(ctx, fTy));
          if (fSize > 1) offset = (offset + fSize - 1) & ~(fSize - 1);
          let physFTy = unwrapPhysicalType(ctx, fTy);
          prop.resolvedIdx = offset;
          prop.resolvedType = physFTy;

          let fInfoPtr = alloc(48);
          let fInfo = changetype<FieldInfo>(fInfoPtr);
          fInfo.namePtr = prop.namePtr;
          fInfo.nameLen = prop.nameLen;
          fInfo.typeId = physFTy;
          fInfo.nominalTypeId = fTy;
          fInfo.offset = offset;
          fInfo.size = fSize;
          if (lastField == 0) st.firstField = fInfoPtr;
          else changetype<FieldInfo>(lastField).next = fInfoPtr;
          lastField = fInfoPtr;
          offset += fSize;
        }
        pPtr = prop.next;
      }
      st.size = (offset + 7) & ~7;
      st.next = ctx.firstStruct;
      ctx.firstStruct = newStPtr;
      node.resolvedIdx = st.size;
      node.resolvedType = TY_STRUCT_BASE + st.id;
      return node.resolvedType;
    }
  }
  if (k == NK_CALL) {
    let callee = changetype<AstNode>(node.left);
    // sizeof(TypeOrExpr)
    if (
      callee.kind == NK_IDENT &&
      chkMatchLit(callee.namePtr, callee.nameLen, 115, 105, 122, 101, 111, 102, 0, 0, 0, 0, 6) &&
      node.firstChild != 0
    ) {
      let arg0 = changetype<AstNode>(node.firstChild);
      let sz: i32 = 4;
      if (arg0.kind == NK_IDENT) {
        let stPtr = findStruct(ctx, arg0.namePtr, arg0.nameLen);
        if (stPtr != 0) {
          sz = changetype<StructInfo>(stPtr).size;
        } else if (findNewtype(ctx, arg0.namePtr, arg0.nameLen) != 0) {
          let nt = changetype<NewtypeInfo>(findNewtype(ctx, arg0.namePtr, arg0.nameLen));
          let baseTy = unwrapNewtype(ctx, TY_NEWTYPE_BASE + nt.id);
          sz = gTargetPtrSize if isPtrType(baseTy) else typeByteSize(baseTy);
        } else if (chkMatchLit(arg0.namePtr, arg0.nameLen, 102, 54, 52, 0, 0, 0, 0, 0, 0, 0, 3) || chkMatchLit(arg0.namePtr, arg0.nameLen, 105, 54, 52, 0, 0, 0, 0, 0, 0, 0, 3) || chkMatchLit(arg0.namePtr, arg0.nameLen, 117, 54, 52, 0, 0, 0, 0, 0, 0, 0, 3)) {
          sz = 8;
        } else if (chkMatchLit(arg0.namePtr, arg0.nameLen, 117, 115, 105, 122, 101, 0, 0, 0, 0, 0, 5)) {
          sz = gTargetPtrSize;
        } else if (chkMatchLit(arg0.namePtr, arg0.nameLen, 117, 56, 0, 0, 0, 0, 0, 0, 0, 0, 2)) {
          sz = 1;
        } else {
          let vTy = unwrapNewtype(ctx, checkExpr(ctx, node.firstChild));
          if (isStructId(vTy)) {
            let vSt = findStructById(ctx, vTy - TY_STRUCT_BASE);
            sz = changetype<StructInfo>(vSt).size if vSt != 0 else 4;
          } else if (isPtrType(vTy)) {
            sz = gTargetPtrSize;
          } else {
            sz = typeByteSize(vTy);
          }
        }
      } else {
        let vTy = unwrapNewtype(ctx, checkExpr(ctx, node.firstChild));
        if (isStructId(vTy)) {
          let vSt = findStructById(ctx, vTy - TY_STRUCT_BASE);
          sz = changetype<StructInfo>(vSt).size if vSt != 0 else 4;
        } else if (isPtrType(vTy)) {
          sz = gTargetPtrSize;
        } else {
          sz = typeByteSize(vTy);
        }
      }
      node.kind = NK_INT;
      node.intVal = sz;
      node.intVal64 = sz as i64;
      node.left = 0;
      node.firstChild = 0;
      node.resolvedType = TY_I32;
      return TY_I32;
    }

    // Special-case threadSpawn(workerFn, stackTop, argPtr) -> -28 before checking arg0 as a local ident
    if (callee.kind == NK_IDENT && callee.nameLen == 11 && chkMatchLit(callee.namePtr, 6, 116, 104, 114, 101, 97, 100, 0, 0, 0, 0, 6) && chkMatchLit(callee.namePtr + 6, 5, 83, 112, 97, 119, 110, 0, 0, 0, 0, 0, 5)) {
      let arg0 = node.firstChild;
      if (arg0 != 0) {
        let a0 = changetype<AstNode>(arg0);
        if (a0.kind == NK_IDENT) {
          let targetFn = findFn(ctx, a0.namePtr, a0.nameLen);
          if (targetFn == 0) {
            checkError(a0);
          } else {
            a0.resolvedIdx = changetype<FnInfo>(targetFn).wasmIdx;
            a0.resolvedType = TY_USIZE;
          }
        } else {
          checkExpr(ctx, arg0);
        }
        let restArg = a0.next;
        while (restArg != 0) {
          checkExpr(ctx, restArg);
          restArg = changetype<AstNode>(restArg).next;
        }
      }
      node.resolvedIdx = -28;
      node.resolvedType = TY_I32;
      return TY_I32;
    }

    // Special-case fnAddr(fnIdent) -> -76 before checking arg0 as a local ident
    if (callee.kind == NK_IDENT && chkMatchLit(callee.namePtr, callee.nameLen, 102, 110, 65, 100, 100, 114, 0, 0, 0, 0, 6)) {
      let arg0 = node.firstChild;
      if (arg0 != 0) {
        let a0 = changetype<AstNode>(arg0);
        if (a0.kind == NK_IDENT) {
          let targetFn = findFn(ctx, a0.namePtr, a0.nameLen);
          if (targetFn == 0) {
            checkError(a0);
          } else {
            let fnIdx = changetype<FnInfo>(targetFn).wasmIdx;
            a0.resolvedIdx = fnIdx;
            a0.resolvedType = TY_USIZE;
            node.intVal = fnIdx;
          }
        } else {
          checkExpr(ctx, arg0);
        }
      }
      node.resolvedIdx = -76;
      node.resolvedType = TY_USIZE;
      return TY_USIZE;
    }

    let savedArgTop: i32 = ctx.argTypesTop;
    let arg = node.firstChild;
    while (arg != 0) {
      pushArgType(ctx, checkExpr(ctx, arg));
      arg = changetype<AstNode>(arg).next;
    }
    // Builtins: load<T>, store<T>, changetype<T>, etc.
    if (callee.kind == NK_IDENT) {
      let cp = callee.namePtr;
      let cl = callee.nameLen;
      let bRes: i32 = checkBuiltinCall(ctx, node, cp, cl);
      if (bRes != -1) {
        ctx.argTypesTop = savedArgTop;
        return bRes;
      }
      let fnPtr = findFn(ctx, cp, cl);
      if (fnPtr == 0) {
        ctx.argTypesTop = savedArgTop;
        if (ctx.inSymBlock != 0) {
          // Symbolic operators (e.g., der, connect, pre) are valid inside @symbolic blocks
          node.resolvedIdx = -10;
          node.resolvedType = TY_F64;
          return TY_F64;
        }
        checkErrorCode(callee, CERR_UNDEFINED_FN, 0, 0);
        return TY_I32;
      }
      let fnInfo = changetype<FnInfo>(fnPtr);
      // Verify argument count & types
      let argNodePtr: usize = node.firstChild;
      let paramNodePtr: usize = changetype<AstNode>(fnInfo.nodePtr).firstChild;
      let ai: i32 = 0;
      while (argNodePtr != 0 && paramNodePtr != 0) {
        let aTy: i32 = load<i32>(ctx.argTypesPtr + (((savedArgTop + ai) * 4) as usize));
        let pTy: i32 = load<i32>(fnInfo.paramTypesPtr + ((ai * 4) as usize)) if fnInfo.paramTypesPtr != 0 && ai < fnInfo.paramCount else changetype<AstNode>(paramNodePtr).resolvedType;
        if (!isCompatibleType(ctx, pTy, aTy)) {
          checkErrorCode(changetype<AstNode>(argNodePtr), CERR_ARG_TYPE_MISMATCH, pTy, aTy);
        } else {
          let uPTy = unwrapNewtype(ctx, pTy);
          let aNode = changetype<AstNode>(argNodePtr);
          if ((uPTy == TY_I64 || uPTy == TY_U64) && aNode.kind == NK_INT) {
            aNode.resolvedType = unwrapPhysicalType(ctx, uPTy);
          }
        }
        argNodePtr = changetype<AstNode>(argNodePtr).next;
        paramNodePtr = changetype<AstNode>(paramNodePtr).next;
        ai += 1;
      }
      if (argNodePtr != 0 || paramNodePtr != 0) {
        checkErrorCode(callee, CERR_ARITY_MISMATCH, 0, 0);
      }
      ctx.argTypesTop = savedArgTop;
      node.resolvedIdx = fnInfo.wasmIdx;
      node.resolvedType = unwrapPhysicalType(ctx, fnInfo.retType);
      return fnInfo.retType;
    }
    if (callee.kind == NK_MEMBER) {
      let lhs = changetype<AstNode>(callee.left);
      if (lhs.kind == NK_IDENT) {
        // memory.grow(pages)
        if (
          chkMatchLit(lhs.namePtr, lhs.nameLen, 109, 101, 109, 111, 114, 121, 0, 0, 0, 0, 6) &&
          chkMatchLit(callee.namePtr, callee.nameLen, 103, 114, 111, 119, 0, 0, 0, 0, 0, 0, 4)
        ) {
          ctx.argTypesTop = savedArgTop;
          node.resolvedIdx = -5;
          node.resolvedType = TY_I32;
          return TY_I32;
        }
        // memory.copy(dst, src, len)
        if (
          chkMatchLit(lhs.namePtr, lhs.nameLen, 109, 101, 109, 111, 114, 121, 0, 0, 0, 0, 6) &&
          chkMatchLit(callee.namePtr, callee.nameLen, 99, 111, 112, 121, 0, 0, 0, 0, 0, 0, 4)
        ) {
          let argC = node.firstChild;
          while (argC != 0) {
            checkExpr(ctx, argC);
            argC = changetype<AstNode>(argC).next;
          }
          ctx.argTypesTop = savedArgTop;
          node.resolvedIdx = -30;
          node.resolvedType = TY_VOID;
          return TY_VOID;
        }
        // memory.fill(dst, val, len)
        if (
          chkMatchLit(lhs.namePtr, lhs.nameLen, 109, 101, 109, 111, 114, 121, 0, 0, 0, 0, 6) &&
          chkMatchLit(callee.namePtr, callee.nameLen, 102, 105, 108, 108, 0, 0, 0, 0, 0, 0, 4)
        ) {
          let argF = node.firstChild;
          while (argF != 0) {
            checkExpr(ctx, argF);
            argF = changetype<AstNode>(argF).next;
          }
          ctx.argTypesTop = savedArgTop;
          node.resolvedIdx = -31;
          node.resolvedType = TY_VOID;
          return TY_VOID;
        }
        let total = lhs.nameLen + 1 + callee.nameLen;
        let mPtr = alloc(total + 1);
        let mi = 0;
        while (mi < lhs.nameLen) {
          store<u8>(mPtr + (mi as usize), load<u8>(lhs.namePtr + (mi as usize)));
          mi += 1;
        }
        store<u8>(mPtr + (lhs.nameLen as usize), 95); // '_'
        mi = 0;
        while (mi < callee.nameLen) {
          store<u8>(mPtr + ((lhs.nameLen + 1 + mi) as usize), load<u8>(callee.namePtr + (mi as usize)));
          mi += 1;
        }
        let fnPtr = findFn(ctx, mPtr, total);
        if (fnPtr != 0) {
          let fnInfo = changetype<FnInfo>(fnPtr);
          let arg2 = node.firstChild;
          while (arg2 != 0) {
            checkExpr(ctx, arg2);
            arg2 = changetype<AstNode>(arg2).next;
          }
          callee.kind = NK_IDENT;
          callee.namePtr = mPtr;
          callee.nameLen = total;
          callee.left = 0;
          ctx.argTypesTop = savedArgTop;
          node.resolvedIdx = fnInfo.wasmIdx;
          node.resolvedType = unwrapPhysicalType(ctx, fnInfo.retType);
          return fnInfo.retType;
        }
      }
      // Instance method call: obj.method(...) -> TypeName_method(obj, ...)
      let recvTy = unwrapNewtype(ctx, checkExpr(ctx, callee.left));
      if (isTypedPtr(recvTy)) recvTy = unwrapNewtype(ctx, ptrElemType(recvTy));
      if (isStructId(recvTy)) {
        let stPtr = findStructById(ctx, recvTy - TY_STRUCT_BASE);
        if (stPtr != 0) {
          let st = changetype<StructInfo>(stPtr);
          let total = st.nameLen + 1 + callee.nameLen;
          let mPtr = alloc(total + 1);
          let mi = 0;
          while (mi < st.nameLen) {
            store<u8>(mPtr + (mi as usize), load<u8>(st.namePtr + (mi as usize)));
            mi += 1;
          }
          store<u8>(mPtr + (st.nameLen as usize), 95); // '_'
          mi = 0;
          while (mi < callee.nameLen) {
            store<u8>(mPtr + ((st.nameLen + 1 + mi) as usize), load<u8>(callee.namePtr + (mi as usize)));
            mi += 1;
          }
          let fnPtr = findFn(ctx, mPtr, total);
          if (fnPtr != 0) {
            let fnInfo = changetype<FnInfo>(fnPtr);
            let argCnt: i32 = 0;
            let ac: usize = node.firstChild;
            while (ac != 0) {
              argCnt += 1;
              ac = changetype<AstNode>(ac).next;
            }
            if (fnInfo.paramCount > argCnt) {
              let recv = changetype<AstNode>(callee.left);
              recv.next = node.firstChild;
              node.firstChild = callee.left;
            }
            callee.kind = NK_IDENT;
            callee.namePtr = mPtr;
            callee.nameLen = total;
            callee.left = 0;
            ctx.argTypesTop = savedArgTop;
            node.resolvedIdx = fnInfo.wasmIdx;
            node.resolvedType = unwrapPhysicalType(ctx, fnInfo.retType);
            return fnInfo.retType;
          }
        }
      }
      // memory.grow(pages)
      ctx.argTypesTop = savedArgTop;
      node.resolvedIdx = -5;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    ctx.argTypesTop = savedArgTop;
    if (ctx.inSymBlock != 0) {
      node.resolvedType = TY_F64;
      return TY_F64;
    }
    checkErrorCode(node, CERR_UNDEFINED_IDENT, 0, 0);
    return TY_I32;
  }
  return TY_VOID;
}

function findLabelInfo(ctx: CheckContext, namePtr: usize, nameLen: i32): usize {
  let cur: usize = ctx.firstLabel;
  while (cur != 0) {
    let l: LabelInfo = changetype<LabelInfo>(cur);
    if (sliceEq(l.namePtr, l.nameLen, namePtr, nameLen)) return cur;
    cur = l.next;
  }
  return 0;
}

function collectLabels(ctx: CheckContext, stmtPtr: usize): void {
  if (stmtPtr == 0) return;
  let node = changetype<AstNode>(stmtPtr);
  if (node.kind == NK_BLOCK) {
    let cur = node.firstChild;
    while (cur != 0) {
      collectLabels(ctx, cur);
      cur = changetype<AstNode>(cur).next;
    }
  } else if (node.kind == NK_LABEL) {
    let lPtr = alloc(40);
    let l = changetype<LabelInfo>(lPtr);
    l.namePtr = node.namePtr;
    l.nameLen = node.nameLen;
    l.id = ctx.labelCount;
    l.nodePtr = stmtPtr;
    node.resolvedIdx = l.id;
    ctx.labelCount += 1;
    l.next = ctx.firstLabel;
    ctx.firstLabel = lPtr;

    // Register block parameters as locals defined at this label's block
    let pPtr = node.firstChild;
    while (pPtr != 0) {
      let pNode = changetype<AstNode>(pPtr);
      let pTy = resolveTypeNode(ctx, pNode.typeNode);
      pNode.resolvedType = unwrapPhysicalType(ctx, pTy);
      pNode.resolvedIdx = addLocal(ctx, pNode.namePtr, pNode.nameLen, pTy, l.id);
      pPtr = pNode.next;
    }
  }
}

@unsafe
function setBit(arr: usize, words: i32, row: i32, bit: i32): void {
  let addr = arr + (((row * words + (bit >> 5)) * 4) as usize);
  store<i32>(addr, load<i32>(addr) | (1 << (bit & 31)));
}

@unsafe
function hasBit(arr: usize, words: i32, row: i32, bit: i32): bool {
  let addr = arr + (((row * words + (bit >> 5)) * 4) as usize);
  return (load<i32>(addr) & (1 << (bit & 31))) != 0;
}

@unsafe
function computeDominators(ctx: CheckContext, bodyPtr: usize): void {
  if (ctx.labelCount <= 0 || bodyPtr == 0) return;
  let n = ctx.labelCount;
  let w = (n + 31) >> 5;
  let preds = alloc(n * w * 4);
  let dom = alloc(n * w * 4);

  // Build CFG predecessor bitsets
  let curBlk = 0;
  let terminated = false;
  let cur = changetype<AstNode>(bodyPtr).firstChild;
  while (cur != 0) {
    let s = changetype<AstNode>(cur);
    if (s.kind == NK_LABEL) {
      if (!terminated && s.resolvedIdx > 0 && curBlk < s.resolvedIdx) {
        setBit(preds, w, s.resolvedIdx, curBlk);
      }
      curBlk = s.resolvedIdx;
      terminated = false;
    } else if (s.kind == NK_JUMP) {
      let tInfo = findLabelInfo(ctx, s.namePtr, s.nameLen);
      if (tInfo != 0) setBit(preds, w, changetype<LabelInfo>(tInfo).id, curBlk);
      if (s.left != 0) {
        let eInfo = findLabelInfo(ctx, s.extPtr, s.extLen);
        if (eInfo != 0) setBit(preds, w, changetype<LabelInfo>(eInfo).id, curBlk);
      }
      terminated = true;
    } else if (s.kind == NK_RETURN) {
      terminated = true;
    }
    cur = s.next;
  }

  // Iterative multi-word dominator fixed-point
  setBit(dom, w, 0, 0); // dom[0] = {0}
  let b = 1;
  while (b < n) {
    let wi = 0;
    while (wi < w) {
      store<i32>(dom + (((b * w + wi) * 4) as usize), -1);
      wi += 1;
    }
    b += 1;
  }

  let tmp = alloc(w * 4);
  let changed = true;
  while (changed) {
    changed = false;
    b = 1;
    while (b < n) {
      let hasPred = false;
      let wi = 0;
      while (wi < w) { store<i32>(tmp + ((wi * 4) as usize), -1); wi += 1; }
      let p = 0;
      while (p < n) {
        if (hasBit(preds, w, b, p)) {
          hasPred = true;
          wi = 0;
          while (wi < w) {
            let tAddr = tmp + ((wi * 4) as usize);
            let pAddr = dom + (((p * w + wi) * 4) as usize);
            store<i32>(tAddr, load<i32>(tAddr) & load<i32>(pAddr));
            wi += 1;
          }
        }
        p += 1;
      }
      if (!hasPred) {
        wi = 0;
        while (wi < w) { store<i32>(tmp + ((wi * 4) as usize), 0); wi += 1; }
      }
      setBit(tmp, w, 0, b);
      wi = 0;
      while (wi < w) {
        let newW = load<i32>(tmp + ((wi * 4) as usize));
        let dAddr = dom + (((b * w + wi) * 4) as usize);
        if (newW != load<i32>(dAddr)) {
          store<i32>(dAddr, newW);
          changed = true;
        }
        wi += 1;
      }
      b += 1;
    }
  }
  ctx.domPtr = dom;
  ctx.domWords = w;
}

@unsafe
function checkStmt(ctx: CheckContext, stmtPtr: usize): void {
  if (stmtPtr == 0) return;
  let node = changetype<AstNode>(stmtPtr);
  let k = node.kind;

  if (k == NK_BLOCK) {
    ctx.scopeDepth += 1;
    let cur = node.firstChild;
    while (cur != 0) {
      checkStmt(ctx, cur);
      cur = changetype<AstNode>(cur).next;
    }
    popScopeLocals(ctx, ctx.scopeDepth);
    ctx.scopeDepth -= 1;
    return;
  }
  if (k == NK_LET) {
    let ty = TY_I32;
    let hasInit = node.right != 0;
    let initTy = TY_I32;
    if (hasInit) {
      initTy = checkExpr(ctx, node.right);
      ty = initTy;
    }
    if (node.typeNode != 0) {
      ty = resolveTypeNode(ctx, node.typeNode);
      if (hasInit && !isCompatibleType(ctx, ty, initTy)) {
        checkErrorCode(changetype<AstNode>(node.right), CERR_TYPE_MISMATCH, ty, initTy);
      }
      if (hasInit) {
        let initNode = changetype<AstNode>(node.right);
        let uTy = unwrapNewtype(ctx, ty);
        if ((uTy == TY_I64 || uTy == TY_U64) && initNode.kind == NK_INT) initNode.resolvedType = unwrapPhysicalType(ctx, uTy);
        else if (uTy == TY_F32 && initNode.kind == NK_FLOAT) initNode.resolvedType = TY_F32;
        else if (isLowpFloat(uTy) && initTy != uTy && isFloatType(initTy)) {
          node.right = wrapCastNode(node.right, unwrapPhysicalType(ctx, initTy), uTy);
        } else if ((uTy == TY_F32 || uTy == TY_F64) && isLowpFloat(initTy)) {
          node.right = wrapCastNode(node.right, unwrapPhysicalType(ctx, initTy), uTy);
        }
      }
    }
    let idx = addLocal(ctx, node.namePtr, node.nameLen, ty, ctx.curBlock);
    if (!hasInit && node.op != 64) {
      let lp = findLocal(ctx, node.namePtr, node.nameLen);
      if (lp != 0) changetype<LocalInfo>(lp).initialized = 0;
    }
    node.resolvedIdx = idx;
    node.resolvedType = unwrapPhysicalType(ctx, ty);
    return;
  }
  if (k == NK_RETURN) {
    if (node.left != 0) {
      let rt = checkExpr(ctx, node.left);
      if (ctx.inferRet != 0) {
        if (ctx.inferredRetType == TY_VOID) {
          ctx.inferredRetType = rt;
        } else if (!isCompatibleType(ctx, ctx.inferredRetType, rt)) {
          checkErrorCode(changetype<AstNode>(node.left), CERR_RETURN_MISMATCH, ctx.inferredRetType, rt);
        }
      } else if (ctx.curRetType == TY_VOID) {
        checkErrorCode(node, CERR_VOID_RETURN, 0, rt);
      } else if (!isCompatibleType(ctx, ctx.curRetType, rt)) {
        checkErrorCode(changetype<AstNode>(node.left), CERR_RETURN_MISMATCH, ctx.curRetType, rt);
      } else {
        let uRet = unwrapNewtype(ctx, ctx.curRetType);
        let lNode = changetype<AstNode>(node.left);
        if ((uRet == TY_I64 || uRet == TY_U64) && lNode.kind == NK_INT) {
          lNode.resolvedType = unwrapPhysicalType(ctx, uRet);
        } else if (isLowpFloat(uRet) && rt != uRet && isFloatType(rt)) {
          node.left = wrapCastNode(node.left, unwrapPhysicalType(ctx, rt), uRet);
        } else if ((uRet == TY_F32 || uRet == TY_F64) && isLowpFloat(rt)) {
          node.left = wrapCastNode(node.left, unwrapPhysicalType(ctx, rt), uRet);
        }
      }
    } else if (ctx.inferRet == 0 && ctx.curRetType != TY_VOID) {
      checkErrorCode(node, CERR_MISSING_RETURN, ctx.curRetType, 0);
    }
    return;
  }
  if (k == NK_IF) {
    let condTy = unwrapNewtype(ctx, checkExpr(ctx, node.left));
    if (condTy == TY_VOID || condTy == TY_STR || isStructId(condTy)) {
      checkErrorCode(changetype<AstNode>(node.left), CERR_TYPE_MISMATCH, TY_BOOL, condTy);
    }
    checkStmt(ctx, node.right);
    if (node.extra != 0) checkStmt(ctx, node.extra);
    return;
  }
  if (k == NK_WHILE) {
    let condTy = unwrapNewtype(ctx, checkExpr(ctx, node.left));
    if (condTy == TY_VOID || condTy == TY_STR || isStructId(condTy)) {
      checkErrorCode(changetype<AstNode>(node.left), CERR_TYPE_MISMATCH, TY_BOOL, condTy);
    }
    ctx.loopDepth += 1;
    checkStmt(ctx, node.right);
    ctx.loopDepth -= 1;
    return;
  }
  if (k == NK_FOR) {
    ctx.scopeDepth += 1;
    if (node.extra != 0) checkStmt(ctx, node.extra);
    if (node.left != 0) {
      let condTy = unwrapNewtype(ctx, checkExpr(ctx, node.left));
      if (condTy == TY_VOID || condTy == TY_STR || isStructId(condTy)) {
        checkErrorCode(changetype<AstNode>(node.left), CERR_TYPE_MISMATCH, TY_BOOL, condTy);
      }
    }
    if (node.right != 0) checkExpr(ctx, node.right);
    ctx.loopDepth += 1;
    if (node.firstChild != 0) checkStmt(ctx, node.firstChild);
    ctx.loopDepth -= 1;
    popScopeLocals(ctx, ctx.scopeDepth);
    ctx.scopeDepth -= 1;
    return;
  }
  if (k == NK_EXPR_STMT) {
    if (node.left != 0) checkExpr(ctx, node.left);
    return;
  }
  if (k == NK_BREAK || k == NK_CONTINUE) {
    if (ctx.loopDepth <= 0) {
      checkError(node);
    }
    return;
  }
  if (k == NK_DEFER) {
    if (node.left != 0) checkStmt(ctx, node.left);
    return;
  }
  if (k == NK_LABEL) {
    ctx.curBlock = node.resolvedIdx;
    return;
  }
  if (k == NK_JUMP) {
    let tPtr = findLabelInfo(ctx, node.namePtr, node.nameLen);
    if (tPtr == 0) {
      checkErrorCode(node, CERR_UNKNOWN_LABEL, 0, 0);
      return;
    }
    let tInfo = changetype<LabelInfo>(tPtr);
    node.resolvedIdx = tInfo.id;
    node.extra = tInfo.nodePtr;
    // Check block-argument types & arity
    let argPtr = node.firstChild;
    let paramPtr = changetype<AstNode>(tInfo.nodePtr).firstChild;
    while (argPtr != 0 && paramPtr != 0) {
      let aTy = checkExpr(ctx, argPtr);
      let paramLocPtr = findLocalByIdx(ctx, changetype<AstNode>(paramPtr).resolvedIdx);
      let pTy = changetype<LocalInfo>(paramLocPtr).typeId if paramLocPtr != 0 else changetype<AstNode>(paramPtr).resolvedType;
      if (!isCompatibleType(ctx, pTy, aTy)) checkErrorCode(changetype<AstNode>(argPtr), CERR_ARG_TYPE_MISMATCH, pTy, aTy);
      argPtr = changetype<AstNode>(argPtr).next;
      paramPtr = changetype<AstNode>(paramPtr).next;
    }
    if (argPtr != 0 || paramPtr != 0) checkErrorCode(node, CERR_BRANCH_ARITY, 0, 0);

    if (node.left != 0) {
      checkExpr(ctx, node.left);
      let ePtr = findLabelInfo(ctx, node.extPtr, node.extLen);
      if (ePtr == 0) {
        checkErrorCode(node, CERR_UNKNOWN_LABEL, 0, 0);
        return;
      }
      let eInfo = changetype<LabelInfo>(ePtr);
      node.intVal = eInfo.id;
      node.typeNode = eInfo.nodePtr;
      let eArgPtr = changetype<AstNode>(node.right).firstChild if node.right != 0 else 0;
      let eParamPtr = changetype<AstNode>(eInfo.nodePtr).firstChild;
      while (eArgPtr != 0 && eParamPtr != 0) {
        let eaTy = checkExpr(ctx, eArgPtr);
        let eParamLocPtr = findLocalByIdx(ctx, changetype<AstNode>(eParamPtr).resolvedIdx);
        let epTy = changetype<LocalInfo>(eParamLocPtr).typeId if eParamLocPtr != 0 else changetype<AstNode>(eParamPtr).resolvedType;
        if (!isCompatibleType(ctx, epTy, eaTy)) checkErrorCode(changetype<AstNode>(eArgPtr), CERR_ARG_TYPE_MISMATCH, epTy, eaTy);
        eArgPtr = changetype<AstNode>(eArgPtr).next;
        eParamPtr = changetype<AstNode>(eParamPtr).next;
      }
      if (eArgPtr != 0 || eParamPtr != 0) checkErrorCode(node, CERR_BRANCH_ARITY, 0, 0);
    }
    return;
  }
}

function resolveDeclIsManaged(declPtr: usize): i32 {
  let decl = changetype<AstNode>(declPtr);
  let res: i32 = 1 if decl.kind == NK_CLASS else 0;
  if ((decl.intVal & 2) != 0) res = 1;
  else if ((decl.intVal & 4) != 0) res = 0;
  let annPtr = decl.extra;
  while (annPtr != 0) {
    let an = changetype<AstNode>(annPtr);
    if (chkMatchLit(an.namePtr, an.nameLen, 109, 97, 110, 97, 103, 101, 100, 0, 0, 0, 7)) {
      res = 1;
    } else if (chkMatchLit(an.namePtr, an.nameLen, 117, 110, 109, 97, 110, 97, 103, 101, 100, 0, 9)) {
      res = 0;
    }
    annPtr = an.next;
  }
  return res;
}

function resolveDeclIsMmio(declPtr: usize): i32 {
  let decl = changetype<AstNode>(declPtr);
  let annPtr = decl.extra;
  while (annPtr != 0) {
    let an = changetype<AstNode>(annPtr);
    if (chkMatchLit(an.namePtr, an.nameLen, 109, 109, 105, 111, 0, 0, 0, 0, 0, 0, 4)) {
      return 1;
    }
    annPtr = an.next;
  }
  return 0;
}

function resolveDeclIsPacked(declPtr: usize): i32 {
  let decl = changetype<AstNode>(declPtr);
  if ((decl.intVal & 1) != 0) return 1;
  let annPtr = decl.extra;
  while (annPtr != 0) {
    let an = changetype<AstNode>(annPtr);
    if (chkMatchLit(an.namePtr, an.nameLen, 112, 97, 99, 107, 101, 100, 0, 0, 0, 0, 6)) {
      return 1;
    }
    annPtr = an.next;
  }
  return 0;
}

function stmtHasBreak(stmtPtr: usize): bool {
  if (stmtPtr == 0) return false;
  let node = changetype<AstNode>(stmtPtr);
  let k = node.kind;
  if (k == NK_BREAK) return true;
  if (k == NK_WHILE || k == NK_FOR) return false;
  if (k == NK_BLOCK) {
    let cur = node.firstChild;
    while (cur != 0) {
      if (stmtHasBreak(cur)) return true;
      cur = changetype<AstNode>(cur).next;
    }
    return false;
  }
  if (k == NK_IF) {
    return stmtHasBreak(node.right) || stmtHasBreak(node.extra);
  }
  if (k == NK_DEFER) {
    return stmtHasBreak(node.left);
  }
  return false;
}

function stmtAlwaysReturns(stmtPtr: usize): bool {
  if (stmtPtr == 0) return false;
  let node = changetype<AstNode>(stmtPtr);
  let k = node.kind;
  if (k == NK_RETURN) return true;
  if (k == NK_BLOCK) {
    let cur = node.firstChild;
    while (cur != 0) {
      if (stmtAlwaysReturns(cur)) return true;
      cur = changetype<AstNode>(cur).next;
    }
    return false;
  }
  if (k == NK_IF) {
    if (node.right != 0 && node.extra != 0) {
      return stmtAlwaysReturns(node.right) && stmtAlwaysReturns(node.extra);
    }
    return false;
  }
  if (k == NK_WHILE) {
    if (node.left != 0) {
      let cond = changetype<AstNode>(node.left);
      if ((cond.kind == NK_BOOL && cond.intVal != 0) || (cond.kind == NK_INT && (cond.intVal != 0 || cond.intVal64 != (0 as i64)))) {
        if (!stmtHasBreak(node.right)) return true;
      }
    }
    return false;
  }
  if (k == NK_EXPR_STMT && node.left != 0) {
    let e = changetype<AstNode>(node.left);
    if (e.kind == NK_CALL && e.left != 0) {
      let cal = changetype<AstNode>(e.left);
      if (cal.kind == NK_IDENT && chkMatchLit(cal.namePtr, cal.nameLen, 104, 111, 115, 116, 95, 101, 120, 105, 116, 0, 9)) {
        return true; // host_exit(...)
      }
    }
  }
  return false;
}

@unsafe
function registerFnInfo(ctx: CheckContext, declPtr: usize, fnIdx: i32, isDeclare: i32): void {
  let decl = changetype<AstNode>(declPtr);
  let fnPtr = alloc(88);
  let f = changetype<FnInfo>(fnPtr);
  f.namePtr = decl.namePtr;
  f.nameLen = decl.nameLen;
  f.isExport = decl.op & 1;
  f.isDeclare = isDeclare;
  if (isDeclare != 0) {
    f.extPtr = decl.extPtr if decl.extLen > 0 else decl.namePtr;
    f.extLen = decl.extLen if decl.extLen > 0 else decl.nameLen;
    ctx.importCount += 1;
  } else {
    ctx.defFnCount += 1;
  }
  f.retType = resolveTypeNode(ctx, decl.extra);
  f.wasmIdx = fnIdx;
  f.nodePtr = declPtr;

  let pCount: i32 = 0;
  let pPtr = decl.firstChild;
  while (pPtr != 0) {
    pCount += 1;
    pPtr = changetype<AstNode>(pPtr).next;
  }
  f.paramCount = pCount;
  if (pCount > 0) {
    let ptPtr = alloc(pCount * 4);
    f.paramTypesPtr = ptPtr;
    let pi: i32 = 0;
    pPtr = decl.firstChild;
    while (pPtr != 0) {
      let pNode = changetype<AstNode>(pPtr);
      let pNom = resolveTypeNode(ctx, pNode.typeNode);
      store<i32>(ptPtr + ((pi * 4) as usize), pNom);
      pNode.resolvedType = unwrapPhysicalType(ctx, pNom);
      pi += 1;
      pPtr = pNode.next;
    }
  }
  decl.resolvedIdx = f.wasmIdx;
  decl.resolvedType = unwrapPhysicalType(ctx, f.retType);
  f.next = ctx.firstFn;
  ctx.firstFn = fnPtr;
  if (ctx.fnBuckets != 0) {
    let bIdx: i32 = fnvHash256(f.namePtr, f.nameLen);
    let slot: usize = ctx.fnBuckets + ((bIdx * 8) as usize);
    f.hashNext = load<usize>(slot);
    store<usize>(slot, fnPtr);
  }
}

function isAllowedEntityBlock(progPtr: usize, decl: AstNode, blkNamePtr: usize, blkNameLen: i32): bool {
  let hasExplicit = false;
  if (decl.extPtr != 0 && decl.extLen > 0) {
    let mc = changetype<AstNode>(progPtr).firstChild;
    while (mc != 0) {
      let mn = changetype<AstNode>(mc);
      if (mn.kind == NK_METACLASS && mn.nameLen == decl.extLen && sliceEq(mn.namePtr, mn.nameLen, decl.extPtr, decl.extLen)) {
        let mch = mn.firstChild;
        while (mch != 0) {
          let mcn = changetype<AstNode>(mch);
          if (mcn.kind == NK_PROP && mcn.op == 9) {
            hasExplicit = true;
            let bid = mcn.firstChild;
            while (bid != 0) {
              let bn = changetype<AstNode>(bid);
              if (bn.nameLen == blkNameLen && sliceEq(bn.namePtr, bn.nameLen, blkNamePtr, blkNameLen)) return true;
              bid = bn.next;
            }
          }
          mch = mcn.next;
        }
      }
      mc = mn.next;
    }
  }
  if (hasExplicit) return false;
  if (!(decl.extLen == 6 && chkMatchLit(decl.extPtr, 6, 101, 110, 116, 105, 116, 121, 0, 0, 0, 0, 6))) return true;
  if (blkNameLen == 8 && chkMatchLit(blkNamePtr, 8, 101, 113, 117, 97, 116, 105, 111, 110, 0, 0, 8)) return true;
  if (blkNameLen == 7 && chkMatchLit(blkNamePtr, 7, 114, 101, 113, 117, 105, 114, 101, 0, 0, 0, 7)) return true;
  if (blkNameLen == 7 && chkMatchLit(blkNamePtr, 7, 112, 114, 111, 99, 101, 115, 115, 0, 0, 0, 7)) return true;
  if (blkNameLen == 4 && chkMatchLit(blkNamePtr, 4, 114, 117, 108, 101, 0, 0, 0, 0, 0, 0, 4)) return true;
  if (blkNameLen == 5 && chkMatchLit(blkNamePtr, 5, 114, 117, 108, 101, 115, 0, 0, 0, 0, 0, 5)) return true;
  if (blkNameLen == 5 && chkMatchLit(blkNamePtr, 5, 116, 97, 98, 108, 101, 0, 0, 0, 0, 0, 5)) return true;
  if (blkNameLen == 4 && chkMatchLit(blkNamePtr, 4, 119, 104, 101, 110, 0, 0, 0, 0, 0, 0, 4)) return true;
  return false;
}

export function checkProgram(progPtr: usize): usize {
  return checkProgramWithSkip(progPtr, 0, 0);
}

@unsafe
export function checkProgramWithSkip(progPtr: usize, skipMaskPtr: usize, skipMaskLen: i32): usize {
  gErrCount = 0;
  gAccumulateErrors = 1;
  let ctxPtr = alloc(256);
  let ctx = changetype<CheckContext>(ctxPtr);
  ctx.structBuckets = alloc(256 * 8);
  ctx.fnBuckets = alloc(256 * 8);
  ctx.globalBuckets = alloc(256 * 8);
  ctx.newtypeBuckets = alloc(256 * 8);
  ctx.argTypesCap = 256;
  ctx.argTypesPtr = alloc(1024);
  ctx.argTypesTop = 0;
  let prog = changetype<AstNode>(progPtr);

  // Pass 1a: Register newtypes, structs, classes, entities, and metaclasses
  let cur = prog.firstChild;
  while (cur != 0) {
    let decl = changetype<AstNode>(cur);
    if (decl.kind == NK_NEWTYPE) {
      let ntPtr = alloc(64);
      let nt = changetype<NewtypeInfo>(ntPtr);
      nt.id = ctx.newtypeCount;
      ctx.newtypeCount += 1;
      nt.namePtr = decl.namePtr;
      nt.nameLen = decl.nameLen;
      nt.typeNode = decl.typeNode;
      nt.unitPtr = decl.extPtr;
      nt.unitLen = decl.extLen;
      nt.next = ctx.firstNewtype;
      ctx.firstNewtype = ntPtr;
      if (ctx.newtypeBuckets != 0) {
        let nbIdx: i32 = fnvHash256(nt.namePtr, nt.nameLen);
        let nSlot: usize = ctx.newtypeBuckets + ((nbIdx * 8) as usize);
        nt.hashNext = load<usize>(nSlot);
        store<usize>(nSlot, ntPtr);
      }
    } else if (decl.kind == NK_STRUCT || decl.kind == NK_CLASS || decl.kind == NK_ENTITY || decl.kind == NK_METACLASS) {
      let stPtr = alloc(64);
      let st = changetype<StructInfo>(stPtr);
      st.id = ctx.structCount;
      ctx.structCount += 1;
      st.namePtr = decl.namePtr;
      st.nameLen = decl.nameLen;
      st.nodePtr = cur;
      st.isManaged = resolveDeclIsManaged(cur);
      st.isMmio = resolveDeclIsMmio(cur);
      st.next = ctx.firstStruct;
      ctx.firstStruct = stPtr;
      if (ctx.structBuckets != 0) {
        let sbIdx: i32 = fnvHash256(st.namePtr, st.nameLen);
        let sSlot: usize = ctx.structBuckets + ((sbIdx * 8) as usize);
        st.hashNext = load<usize>(sSlot);
        store<usize>(sSlot, stPtr);
      }
      decl.resolvedIdx = st.id;
    }
    cur = decl.next;
  }

  // Pass 1b: Compute struct/class/entity field offsets & sizes
  cur = prog.firstChild;
  while (cur != 0) {
    let decl = changetype<AstNode>(cur);
    if (decl.kind == NK_STRUCT || decl.kind == NK_CLASS || decl.kind == NK_ENTITY || decl.kind == NK_METACLASS) {
      let stPtr = findStruct(ctx, decl.namePtr, decl.nameLen);
      let st = changetype<StructInfo>(stPtr);
      let isPacked: i32 = resolveDeclIsPacked(cur);
      let minAlign: i32 = (decl.intVal >> 8) & 255;
      let offset = 0;
      let lastField: usize = 0;
      let maxFieldAlign: i32 = 4;
      let fNodePtr = decl.firstChild;
      while (fNodePtr != 0) {
        let fNode = changetype<AstNode>(fNodePtr);
        if (fNode.kind == NK_FIELD || fNode.kind == NK_PROP) {
          let fTy = TY_I32;
          if (fNode.typeNode != 0) {
            fTy = resolveTypeNode(ctx, fNode.typeNode);
          } else if (fNode.right != 0) {
            let rk = changetype<AstNode>(fNode.right).kind;
            if (rk == NK_FLOAT) fTy = TY_F64;
            else if (rk == NK_BOOL) fTy = TY_BOOL;
            else if (rk == NK_STR) fTy = TY_USIZE;
          }
          let physFTy = unwrapPhysicalType(ctx, fTy);
          fNode.resolvedType = physFTy;
          let fSize = typeByteSize(unwrapNewtype(ctx, fTy));
          let align = 1 if isPacked != 0 else fSize;
          if (isPacked == 0 && (fSize == 8 || align == 8)) maxFieldAlign = 8;
          if (align > 1) {
            offset = (offset + align - 1) & ~(align - 1);
          }
          let fInfoPtr = alloc(48);
          let fInfo = changetype<FieldInfo>(fInfoPtr);
          fInfo.namePtr = fNode.namePtr;
          fInfo.nameLen = fNode.nameLen;
          fInfo.typeId = physFTy;
          fInfo.nominalTypeId = fTy;
          fInfo.offset = offset;
          fInfo.size = fSize;
          if (lastField == 0) st.firstField = fInfoPtr;
          else changetype<FieldInfo>(lastField).next = fInfoPtr;
          lastField = fInfoPtr;
          offset += fSize;
        }
        fNodePtr = fNode.next;
      }
      let structAlign: i32 = 1 if isPacked != 0 else maxFieldAlign;
      if (minAlign > structAlign) structAlign = minAlign;
      st.size = offset if structAlign <= 1 else ((offset + structAlign - 1) & ~(structAlign - 1));
      decl.resolvedType = st.size;
    }
    cur = decl.next;
  }

  // Pass 1c: Register globals and functions (imports first, then defined)
  let fnIdx = 0;
  // Imports
  cur = prog.firstChild;
  while (cur != 0) {
    let decl = changetype<AstNode>(cur);
    if (decl.kind == NK_FN && (decl.op & 2) != 0) {
      registerFnInfo(ctx, cur, fnIdx, 1);
      fnIdx += 1;
    }
    cur = decl.next;
  }

  // Defined functions & globals
  cur = prog.firstChild;
  while (cur != 0) {
    let decl = changetype<AstNode>(cur);
    if (decl.kind == NK_FN && (decl.op & 2) == 0) {
      registerFnInfo(ctx, cur, fnIdx, 0);
      fnIdx += 1;
    } else if (decl.kind == NK_GLOBAL_LET) {
      let gPtr = alloc(48);
      let g = changetype<GlobalInfo>(gPtr);
      g.namePtr = decl.namePtr;
      g.nameLen = decl.nameLen;
      g.typeId = resolveTypeNode(ctx, decl.typeNode) if decl.typeNode != 0 else TY_I32;
      g.globalIdx = ctx.globalCount;
      g.nodePtr = cur;
      ctx.globalCount += 1;
      decl.resolvedIdx = g.globalIdx;
      decl.resolvedType = unwrapPhysicalType(ctx, g.typeId);
      g.next = ctx.firstGlobal;
      ctx.firstGlobal = gPtr;
      if (ctx.globalBuckets != 0) {
        let gbIdx: i32 = fnvHash256(g.namePtr, g.nameLen);
        let gSlot: usize = ctx.globalBuckets + ((gbIdx * 8) as usize);
        g.hashNext = load<usize>(gSlot);
        store<usize>(gSlot, gPtr);
      }
    }
    cur = decl.next;
  }

  // Pass 2: Check function bodies, global initializers, & symbolic blocks
  let defFnIdx: i32 = 0;
  cur = prog.firstChild;
  while (cur != 0) {
    let decl = changetype<AstNode>(cur);
    if (decl.kind == NK_GLOBAL_LET && decl.right != 0) {
      let gInitTy = checkExpr(ctx, decl.right);
      let gInfoPtr = findGlobal(ctx, decl.namePtr, decl.nameLen);
      if (decl.typeNode == 0) {
        decl.resolvedType = unwrapPhysicalType(ctx, gInitTy);
        if (gInfoPtr != 0) changetype<GlobalInfo>(gInfoPtr).typeId = gInitTy;
      } else {
        let gTy = changetype<GlobalInfo>(gInfoPtr).typeId if gInfoPtr != 0 else decl.resolvedType;
        if (!isCompatibleType(ctx, gTy, gInitTy)) {
          checkErrorCode(changetype<AstNode>(decl.right), CERR_TYPE_MISMATCH, gTy, gInitTy);
        } else {
          let uGTy = unwrapNewtype(ctx, gTy);
          let rNode = changetype<AstNode>(decl.right);
          if ((uGTy == TY_I64 || uGTy == TY_U64) && rNode.kind == NK_INT) {
            rNode.resolvedType = unwrapPhysicalType(ctx, uGTy);
          }
        }
      }
    } else if (decl.kind == NK_RECORD_LIT || decl.kind == NK_ARRAY_LIT) {
      checkExpr(ctx, cur);
    } else if (decl.kind == NK_ENTITY || decl.kind == NK_METACLASS) {
      let stPtr = findStruct(ctx, decl.namePtr, decl.nameLen);
      if (stPtr != 0) {
        ctx.firstLocal = 0;
        ctx.localCount = 0;
        ctx.localTypesPtr = 0;
        ctx.scopeDepth = 1;
        let fPtr = changetype<StructInfo>(stPtr).firstField;
        while (fPtr != 0) {
          let f = changetype<FieldInfo>(fPtr);
          addLocal(ctx, f.namePtr, f.nameLen, f.nominalTypeId if f.nominalTypeId != 0 else f.typeId, -1);
          fPtr = f.next;
        }
        ctx.scopeDepth = 1;
        ctx.inSymBlock = 1;
        let child = decl.firstChild;
        while (child != 0) {
          let ch = changetype<AstNode>(child);
          if (ch.kind == NK_SYM_BLOCK) {
            if (decl.kind == NK_ENTITY && !isAllowedEntityBlock(progPtr, decl, ch.namePtr, ch.nameLen)) {
              checkErrorCode(ch, CERR_UNKNOWN, 0, 0);
            }
            ctx.symBlockCount += 1;
            let isTableBlk: bool = ch.nameLen == 5 && load<u8>(ch.namePtr) == 116 && load<u8>(ch.namePtr + 1) == 97 && load<u8>(ch.namePtr + 2) == 98 && load<u8>(ch.namePtr + 3) == 108 && load<u8>(ch.namePtr + 4) == 101;
            let stmtExpr = ch.firstChild;
            if (isTableBlk) {
              // Skip type ident and column-name array; check row expressions
              if (stmtExpr != 0) stmtExpr = changetype<AstNode>(stmtExpr).next;
              if (stmtExpr != 0) stmtExpr = changetype<AstNode>(stmtExpr).next;
            }
            while (stmtExpr != 0) {
              let sk = changetype<AstNode>(stmtExpr).kind;
              if (isTableBlk && sk == NK_ARRAY_LIT) {
                let cell: usize = changetype<AstNode>(stmtExpr).firstChild;
                while (cell != 0) {
                  checkExpr(ctx, cell);
                  cell = changetype<AstNode>(cell).next;
                }
              } else if (sk == NK_IF || sk == NK_BLOCK || sk == NK_EXPR_STMT || sk == NK_LET || sk == NK_FOR) {
                checkStmt(ctx, stmtExpr);
              } else {
                checkExpr(ctx, stmtExpr);
              }
              stmtExpr = changetype<AstNode>(stmtExpr).next;
            }
          }
          child = ch.next;
        }
        ctx.inSymBlock = 0;
        popScopeLocals(ctx, 1);
        ctx.scopeDepth = 0;
      ctx.loopDepth = 0;
        ctx.loopDepth = 0;
      }
    } else if (decl.kind == NK_FN && (decl.op & 2) == 0) {
      let skipFn: bool = skipMaskPtr != 0 && defFnIdx < skipMaskLen && load<u8>(skipMaskPtr + (defFnIdx as usize)) != 0;
      defFnIdx += 1;
      if (skipFn) {
        cur = decl.next;
        continue;
      }
      let fnInfoPtr = findFn(ctx, decl.namePtr, decl.nameLen);
      ctx.firstLocal = 0;
      ctx.localCount = 0;
      ctx.localTypesCap = 256;
      ctx.localTypesPtr = alloc(1024);
      ctx.scopeDepth = 0;
      ctx.loopDepth = 0;
      ctx.curRetType = changetype<FnInfo>(fnInfoPtr).retType if fnInfoPtr != 0 else decl.resolvedType;
      ctx.inferRet = 1 if decl.extra == 0 else 0;
      ctx.inferredRetType = TY_VOID;
      ctx.isSsa = 1 if (decl.op & 8) != 0 else 0;
      ctx.inNoGc = 1 if (decl.op & 16) != 0 else 0;
      if (ctx.inNoGc == 0 && decl.typeNode != 0) {
        let aCur = decl.typeNode;
        while (aCur != 0) {
          let an = changetype<AstNode>(aCur);
          let isNoGc = chkMatchLit(an.namePtr, an.nameLen, 110, 111, 95, 103, 99, 0, 0, 0, 0, 0, 5);
          let isKernel = chkMatchLit(an.namePtr, an.nameLen, 107, 101, 114, 110, 101, 108, 0, 0, 0, 0, 6);
          if (isNoGc || isKernel) { ctx.inNoGc = 1; break; }
          aCur = an.next;
        }
      }
      ctx.firstLabel = 0;
      ctx.labelCount = 0;
      ctx.curBlock = 0;
      ctx.domPtr = 0;

      let pPtr = decl.firstChild;
      let pi: i32 = 0;
      while (pPtr != 0) {
        let pNode = changetype<AstNode>(pPtr);
        let pNominalTy: i32 = pNode.resolvedType;
        if (fnInfoPtr != 0) {
          let fi = changetype<FnInfo>(fnInfoPtr);
          if (fi.paramTypesPtr != 0 && pi < fi.paramCount) {
            pNominalTy = load<i32>(fi.paramTypesPtr + ((pi * 4) as usize));
          }
        }
        pNode.resolvedIdx = addLocal(ctx, pNode.namePtr, pNode.nameLen, pNominalTy, -1);
        pi += 1;
        pPtr = pNode.next;
      }
      collectLabels(ctx, decl.right);
      if (ctx.isSsa != 0) {
        computeDominators(ctx, decl.right);
      }
      checkStmt(ctx, decl.right);
      if (ctx.inferRet != 0) {
        decl.resolvedType = unwrapPhysicalType(ctx, ctx.inferredRetType);
        if (fnInfoPtr != 0) changetype<FnInfo>(fnInfoPtr).retType = ctx.inferredRetType;
      }
      let finalRetTy: i32 = ctx.inferredRetType if ctx.inferRet != 0 else ctx.curRetType;
      if (finalRetTy != TY_VOID && decl.right != 0 && ctx.labelCount == 0 && decl.extLen == 0) {
        if (!stmtAlwaysReturns(decl.right)) {
          checkErrorCode(decl, CERR_MISSING_RETURN, finalRetTy, 0);
        }
      }
      ctx.inferRet = 0;
      ctx.isSsa = 0;
      ctx.inNoGc = 0;
      // Store total local count (params + body locals) in decl.intVal and labelCount in decl.extLen
      decl.intVal = ctx.localCount;
      decl.extPtr = ctx.localTypesPtr;
      decl.extLen = ctx.labelCount;
    }
    cur = decl.next;
  }

  gAccumulateErrors = 0;
  if (gErrCount > 0 && gExitOnError != 0) host_exit(1);
  prog.extra = ctxPtr;
  return ctxPtr;
}

// SPDX-License-Identifier: AGPL-3.0-or-later
import { s0Alloc, host_eprint, host_exit, sliceEq } from "./arena";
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
  NK_FOR_IN,
  NK_FSTR,
  NK_GLOBAL_LET,
  NK_IDENT,
  NK_IF,
  NK_IMPL,
  NK_INDEX,
  NK_INT,
  NK_IS,
  NK_JUMP,
  NK_LABEL,
  NK_LAMBDA,
  NK_LET,
  NK_MEMBER,
  NK_METACLASS,
  NK_NEWTYPE,
  NK_PARAM,
  NK_PROP,
  NK_RANGE,
  NK_RECORD_LIT,
  NK_RETURN,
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
  TK_BANG,
  TK_CARET,
  TK_DOTDOT_EQ,
  TK_EQ,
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
  TK_PLUSEQ,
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
export const TY_STRUCT_BASE: i32 = 100;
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

@reference
export struct FieldInfo {
  namePtr: usize;
  nameLen: i32;
  typeId: i32;
  offset: i32;
  size: i32;
  next: usize;
  nominalTypeId: i32;
}

@reference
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

@reference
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

@reference
export struct GlobalInfo {
  namePtr: usize;
  nameLen: i32;
  typeId: i32;
  globalIdx: i32;
  nodePtr: usize;
  next: usize;
  hashNext: usize;
}

@reference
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

@reference
export struct S0LambdaCap {
  namePtr: usize;
  nameLen: i32;
  localIdx: i32;
  typeId: i32;
  next: usize;
}

@reference
export struct S0LocalLambda {
  namePtr: usize;
  nameLen: i32;
  fnInfoPtr: usize;
  firstCap: usize;
  depth: i32;
  next: usize;
}

@reference
export struct StrEntry {
  ptr: usize;
  len: i32;
  offset: i32;
  next: usize;
}

@reference
export struct LabelInfo {
  namePtr: usize;
  nameLen: i32;
  id: i32;
  nodePtr: usize;
  next: usize;
}

@reference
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

@reference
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
  progPtr: usize;
  nextFnIdx: i32;
  firstLambda: usize;
  lambdaCounter: i32;
}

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
let gTargetPtrSize: i32 = 4;

function eprintI32(v: i32): void {
  let buf = s0Alloc(16);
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


function eprintC(c0: i32, c1: i32, c2: i32, c3: i32, c4: i32, c5: i32, c6: i32, c7: i32): void {
  let b: usize = s0Alloc(8);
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

function eprintC1(c0: i32): void {
  let b: usize = s0Alloc(1);
  store<u8>(b, c0 as u8);
  host_eprint(b, 1);
}

function eprintTypeName(ty: i32): void {
  if (ty == TY_I32) { eprintC(105, 51, 50, 0, 0, 0, 0, 0); return; } // i32
  if (ty == TY_I64) { eprintC(105, 54, 52, 0, 0, 0, 0, 0); return; } // i64
  if (ty == TY_F32) { eprintC(102, 51, 50, 0, 0, 0, 0, 0); return; } // f32
  if (ty == TY_F64) { eprintC(102, 54, 52, 0, 0, 0, 0, 0); return; } // f64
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

function eprintQuotedName(node: AstNode): void {
  if (node.namePtr != 0 && node.nameLen > 0) {
    eprintC(32, 39, 0, 0, 0, 0, 0, 0); // " '"
    host_eprint(node.namePtr, node.nameLen);
    eprintC1(39); // "'"
  }
}

export function checkErrorCode(node: AstNode, errCode: i32, expectedTy: i32, actualTy: i32): void {
  gErrCount += 1;
  let ln: i32 = (node.line if node.line > 0 else 1);
  let cl: i32 = (node.col if node.col > 0 else 1);
  eprintI32(ln);
  eprintC1(58); // ':'
  eprintI32(cl);
  if (node.endLine > 0 && node.endCol > 0) {
    eprintC1(45); // '-'
    eprintI32(node.endLine);
    eprintC1(58); // ':'
    eprintI32(node.endCol);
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
  if (gAccumulateErrors == 0) host_exit(1);
}

export function checkError(node: AstNode): void {
  checkErrorCode(node, CERR_UNKNOWN, 0, 0);
}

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
        nt.baseType = (bt if bt != 0 else TY_I32);
      }
      return (nt.baseType if nt.baseType > 0 else TY_I32);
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

function isNullLiteral(nodePtr: usize): bool {
  if (nodePtr == 0) return false;
  let n = changetype<AstNode>(nodePtr);
  return n.kind == NK_INT && n.op == 1 && n.intVal == 0;
}

function isNullableType(ctx: CheckContext, ty: i32): bool {
  let u = unwrapNewtype(ctx, ty);
  return isStructId(u) || isPtrType(u) || u == TY_STR;
}

let s0ChkTmpCounter: i32 = 0;

function s0ChkFreshName(p0: u8, p1: u8, outLen: usize): usize {
  let n = s0ChkTmpCounter;
  s0ChkTmpCounter += 1;
  let buf = s0Alloc(20);
  store<u8>(buf, 95); store<u8>(buf + 1, 95); store<u8>(buf + 2, 99); store<u8>(buf + 3, 107);
  store<u8>(buf + 4, p0); store<u8>(buf + 5, p1);
  let pos = 6;
  if (n == 0) {
    store<u8>(buf + 6, 48); pos = 7;
  } else {
    let tmp = s0Alloc(12);
    let k = 0;
    while (n > 0) { store<u8>(tmp + (k as usize), (48 + (n % 10)) as u8); n = n / 10; k += 1; }
    while (k > 0) { k -= 1; store<u8>(buf + (pos as usize), load<u8>(tmp + (k as usize))); pos += 1; }
  }
  store<u8>(buf + (pos as usize), 0);
  store<i32>(outLen, pos);
  return buf;
}

function s0ChkLitStr(s0: u8, s1: u8, s2: u8, s3: u8, s4: u8, s5: u8, s6: u8, s7: u8, s8: u8, s9: u8, len: i32): usize {
  let b = s0Alloc(len + 1);
  if (len > 0) store<u8>(b + 0, s0);
  if (len > 1) store<u8>(b + 1, s1);
  if (len > 2) store<u8>(b + 2, s2);
  if (len > 3) store<u8>(b + 3, s3);
  if (len > 4) store<u8>(b + 4, s4);
  if (len > 5) store<u8>(b + 5, s5);
  if (len > 6) store<u8>(b + 6, s6);
  if (len > 7) store<u8>(b + 7, s7);
  if (len > 8) store<u8>(b + 8, s8);
  if (len > 9) store<u8>(b + 9, s9);
  store<u8>(b + (len as usize), 0);
  return b;
}

function s0ChkJoin(aPtr: usize, aLen: i32, bPtr: usize, bLen: i32, outLen: usize): usize {
  let total = aLen + bLen;
  let buf = s0Alloc(total + 1);
  let i = 0;
  while (i < aLen) { store<u8>(buf + (i as usize), load<u8>(aPtr + (i as usize))); i += 1; }
  i = 0;
  while (i < bLen) { store<u8>(buf + ((aLen + i) as usize), load<u8>(bPtr + (i as usize))); i += 1; }
  store<u8>(buf + (total as usize), 0);
  store<i32>(outLen, total);
  return buf;
}

function isStringType(ctx: CheckContext, ty: i32): bool {
  let u = unwrapNewtype(ctx, ty);
  if (!isStructId(u)) return false;
  let stPtr = findStructById(ctx, u - TY_STRUCT_BASE);
  if (stPtr == 0) return false;
  let st = changetype<StructInfo>(stPtr);
  if (chkMatchLit(st.namePtr, st.nameLen, 83, 116, 114, 105, 110, 103, 0, 0, 0, 0, 6)) return true; // "String"
  if (chkMatchLit(st.namePtr, st.nameLen, 83, 116, 114, 105, 110, 103, 0, 0, 0, 0, 6)) return true; // "String"
  return false;
}

function findStringNewFn(ctx: CheckContext): usize {
  let svNew = s0ChkLitStr(83, 116, 114, 105, 110, 103, 0, 0, 0, 0, 6);
  let suf = s0ChkLitStr(95, 110, 101, 119, 0, 0, 0, 0, 0, 0, 4);
  let lenOut = s0Alloc(4);
  let nm = s0ChkJoin(svNew, 6, suf, 4, lenOut);
  return findFn(ctx, nm, load<i32>(lenOut));
}

function findStringEqualsFn(ctx: CheckContext): usize {
  let sv = s0ChkLitStr(83, 116, 114, 105, 110, 103, 0, 0, 0, 0, 6);
  let suf = s0ChkLitStr(95, 101, 113, 117, 97, 108, 115, 0, 0, 0, 7);
  let lenOut = s0Alloc(4);
  let nm = s0ChkJoin(sv, 6, suf, 7, lenOut);
  return findFn(ctx, nm, load<i32>(lenOut));
}

function tryCoerceStrLitToString(ctx: CheckContext, exprPtr: usize, expectedTy: i32): i32 {
  if (exprPtr == 0 || !isStringType(ctx, expectedTy)) return 0;
  let node = changetype<AstNode>(exprPtr);
  if (node.kind != NK_STR) return 0;
  let fnPtr = findStringNewFn(ctx);
  if (fnPtr == 0) return 0;
  let fnInfo = changetype<FnInfo>(fnPtr);
  let dataOff = node.resolvedIdx;
  let strLen = node.nameLen;
  let cal = newNode(NK_IDENT, node.line, node.col);
  changetype<AstNode>(cal).namePtr = fnInfo.namePtr;
  changetype<AstNode>(cal).nameLen = fnInfo.nameLen;
  let a0 = newNode(NK_INT, node.line, node.col);
  changetype<AstNode>(a0).intVal = dataOff;
  changetype<AstNode>(a0).intVal64 = dataOff as i64;
  changetype<AstNode>(a0).resolvedType = TY_USIZE;
  let a1 = newNode(NK_INT, node.line, node.col);
  changetype<AstNode>(a1).intVal = strLen;
  changetype<AstNode>(a1).intVal64 = strLen as i64;
  changetype<AstNode>(a1).resolvedType = TY_I32;
  changetype<AstNode>(a0).next = a1;
  node.kind = NK_CALL;
  node.left = cal;
  node.right = 0;
  node.firstChild = a0;
  node.resolvedIdx = fnInfo.wasmIdx;
  node.resolvedType = unwrapPhysicalType(ctx, fnInfo.retType);
  return expectedTy;
}

function cloneAstExprChk(srcPtr: usize): usize {
  if (srcPtr == 0) return 0;
  let src = changetype<AstNode>(srcPtr);
  let dstPtr = newNode(src.kind, src.line, src.col);
  let dst = changetype<AstNode>(dstPtr);
  dst.op = src.op;
  dst.intVal = src.intVal;
  dst.intVal64 = src.intVal64;
  dst.floatVal = src.floatVal;
  dst.namePtr = src.namePtr;
  dst.nameLen = src.nameLen;
  dst.extPtr = src.extPtr;
  dst.extLen = src.extLen;
  dst.typeNode = cloneAstExprChk(src.typeNode);
  dst.left = cloneAstExprChk(src.left);
  dst.right = cloneAstExprChk(src.right);
  dst.extra = cloneAstExprChk(src.extra);
  let ch = src.firstChild;
  while (ch != 0) {
    appendChild(dstPtr, cloneAstExprChk(ch));
    ch = changetype<AstNode>(ch).next;
  }
  return dstPtr;
}

function makeChkCall1(namePtr: usize, nameLen: i32, a0: usize, line: i32, col: i32): usize {
  let id = newNode(NK_IDENT, line, col);
  changetype<AstNode>(id).namePtr = namePtr;
  changetype<AstNode>(id).nameLen = nameLen;
  let c = newNode(NK_CALL, line, col);
  changetype<AstNode>(c).left = id;
  appendChild(c, a0);
  return c;
}

function makeChkCall2(namePtr: usize, nameLen: i32, a0: usize, a1: usize, line: i32, col: i32): usize {
  let id = newNode(NK_IDENT, line, col);
  changetype<AstNode>(id).namePtr = namePtr;
  changetype<AstNode>(id).nameLen = nameLen;
  let c = newNode(NK_CALL, line, col);
  changetype<AstNode>(c).left = id;
  appendChild(c, a0);
  appendChild(c, a1);
  return c;
}

function makeChkCall3(namePtr: usize, nameLen: i32, a0: usize, a1: usize, a2: usize, line: i32, col: i32): usize {
  let id = newNode(NK_IDENT, line, col);
  changetype<AstNode>(id).namePtr = namePtr;
  changetype<AstNode>(id).nameLen = nameLen;
  let c = newNode(NK_CALL, line, col);
  changetype<AstNode>(c).left = id;
  appendChild(c, a0);
  appendChild(c, a1);
  appendChild(c, a2);
  return c;
}

function makeChkIdent(ptr: usize, len: i32, line: i32, col: i32): usize {
  let id = newNode(NK_IDENT, line, col);
  changetype<AstNode>(id).namePtr = ptr;
  changetype<AstNode>(id).nameLen = len;
  return id;
}

function makeChkSbCallName(prefixPtr: usize, prefixLen: i32, m0: u8, m1: u8, m2: u8, m3: u8, m4: u8, m5: u8, m6: u8, m7: u8, m8: u8, m9: u8, mLen: i32, outLen: usize): usize {
  let mPtr = s0ChkLitStr(m0, m1, m2, m3, m4, m5, m6, m7, m8, m9, mLen);
  return s0ChkJoin(prefixPtr, prefixLen, mPtr, mLen, outLen);
}

function appendMissingDefaultArgs(ctx: CheckContext, callNode: AstNode, fnInfo: FnInfo, firstParamPtr: usize, savedArgTop: i32): void {
  let pPtr = firstParamPtr;
  while (pPtr != 0) {
    let pNode = changetype<AstNode>(pPtr);
    if (pNode.right == 0) {
      checkErrorCode(changetype<AstNode>(callNode.left), CERR_ARITY_MISMATCH, 0, 0);
      return;
    }
    let defClone = cloneAstExprChk(pNode.right);
    let aTy = checkExpr(ctx, defClone);
    let pTy = pNode.resolvedType;
    let cTy = tryCoerceStrLitToString(ctx, defClone, pTy);
    if (cTy != 0) aTy = cTy;
    if (!isCompatibleType(ctx, pTy, aTy) && !(isNullLiteral(defClone) && isNullableType(ctx, pTy))) {
      checkErrorCode(changetype<AstNode>(defClone), CERR_ARG_TYPE_MISMATCH, pTy, aTy);
    }
    changetype<AstNode>(defClone).next = 0;
    appendChild(changetype<usize>(callNode), defClone);
    pPtr = pNode.next;
  }
  let _s = savedArgTop;
  let _f = fnInfo;
}

function findStructField(stPtr: usize, namePtr: usize, nameLen: i32): usize {
  let fPtr = changetype<StructInfo>(stPtr).firstField;
  while (fPtr != 0) {
    let f = changetype<FieldInfo>(fPtr);
    if (sliceEq(f.namePtr, f.nameLen, namePtr, nameLen)) return fPtr;
    fPtr = f.next;
  }
  return 0;
}

function checkFstrExpr(ctx: CheckContext, exprPtr: usize): i32 {
  let node = changetype<AstNode>(exprPtr);
  let ln = node.line;
  let cl = node.col;
  let sbName = s0ChkLitStr(83, 116, 114, 105, 110, 103, 66, 117, 102, 102, 10);
  let sbFull = s0ChkJoin(sbName, 10, s0ChkLitStr(101, 114, 0, 0, 0, 0, 0, 0, 0, 0, 2), 2, s0Alloc(4));
  let sbStPtr = findStruct(ctx, sbFull, 12);
  if (sbStPtr == 0) {
    // Fallback if StringBuffer wasn't loaded: just check children and return TY_STR
    let ch = node.firstChild;
    while (ch != 0) { checkExpr(ctx, ch); ch = changetype<AstNode>(ch).next; }
    node.resolvedType = TY_STR;
    return TY_STR;
  }

  let lenOut = s0Alloc(4);
  let tmpPtr = s0ChkFreshName(115, 98, lenOut); // "__cksbN"
  let tmpLen = load<i32>(lenOut);

  let blkPtr = newNode(NK_BLOCK, ln, cl);
  // let __cksbN: StringBuffer = s0Alloc(sizeof(StringBuffer)) as StringBuffer;
  let szInt = newNode(NK_INT, ln, cl);
  changetype<AstNode>(szInt).intVal = changetype<StructInfo>(sbStPtr).size;
  changetype<AstNode>(szInt).intVal64 = changetype<StructInfo>(sbStPtr).size as i64;
  let alCall = makeChkCall1(s0ChkLitStr(97, 108, 108, 111, 99, 0, 0, 0, 0, 0, 5), 5, szInt, ln, cl);
  let sbTy = newNode(NK_TYPE_NAMED, ln, cl);
  changetype<AstNode>(sbTy).namePtr = sbFull;
  changetype<AstNode>(sbTy).nameLen = 12;
  let castPtr = newNode(NK_CAST, ln, cl);
  changetype<AstNode>(castPtr).left = alCall;
  changetype<AstNode>(castPtr).typeNode = sbTy;
  let letNode = newNode(NK_LET, ln, cl);
  changetype<AstNode>(letNode).namePtr = tmpPtr;
  changetype<AstNode>(letNode).nameLen = tmpLen;
  let sbTy2 = newNode(NK_TYPE_NAMED, ln, cl);
  changetype<AstNode>(sbTy2).namePtr = sbFull;
  changetype<AstNode>(sbTy2).nameLen = 12;
  changetype<AstNode>(letNode).typeNode = sbTy2;
  changetype<AstNode>(letNode).right = castPtr;
  appendChild(blkPtr, letNode);

  // StringBuffer_constructor(__cksbN, 64);
  let sbPfx = s0ChkJoin(sbFull, 12, s0ChkLitStr(95, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1), 1, s0Alloc(4));
  let ctorNmLen = s0Alloc(4);
  let ctorNm = s0ChkJoin(sbPfx, 13, s0ChkLitStr(99, 111, 110, 115, 116, 114, 117, 99, 116, 111, 10), 10, ctorNmLen);
  ctorNm = s0ChkJoin(ctorNm, load<i32>(ctorNmLen), s0ChkLitStr(114, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1), 1, ctorNmLen);
  let capInt = newNode(NK_INT, ln, cl);
  changetype<AstNode>(capInt).intVal = 64;
  changetype<AstNode>(capInt).intVal64 = 64 as i64;
  let ctorEs = newNode(NK_EXPR_STMT, ln, cl);
  changetype<AstNode>(ctorEs).left = makeChkCall2(ctorNm, load<i32>(ctorNmLen), makeChkIdent(tmpPtr, tmpLen, ln, cl), capInt, ln, cl);
  appendChild(blkPtr, ctorEs);

  // ByteBuffer_ prefix
  let bbFull = s0ChkLitStr(66, 121, 116, 101, 66, 117, 102, 102, 101, 114, 10);
  let bbPfx = s0ChkJoin(bbFull, 10, s0ChkLitStr(95, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1), 1, s0Alloc(4));
  let bufField = s0ChkLitStr(98, 117, 102, 102, 101, 114, 0, 0, 0, 0, 6);

  let ch = node.firstChild;
  while (ch != 0) {
    let cn = changetype<AstNode>(ch);
    let nxt = cn.next;
    cn.next = 0;
    let stmtCall: usize = 0;
    if (cn.kind == NK_STR) {
      if (cn.nameLen > 0) {
        let nmLen = s0Alloc(4);
        let nm = makeChkSbCallName(bbPfx, 11, 119, 114, 105, 116, 101, 66, 121, 116, 101, 115, 10, nmLen);
        let mem = newNode(NK_MEMBER, cn.line, cn.col);
        changetype<AstNode>(mem).left = makeChkIdent(tmpPtr, tmpLen, cn.line, cn.col);
        changetype<AstNode>(mem).namePtr = bufField;
        changetype<AstNode>(mem).nameLen = 6;
        let sl = newNode(NK_INT, cn.line, cn.col);
        changetype<AstNode>(sl).intVal = cn.nameLen;
        changetype<AstNode>(sl).intVal64 = cn.nameLen as i64;
        stmtCall = makeChkCall3(nm, load<i32>(nmLen), mem, ch, sl, cn.line, cn.col);
      }
    } else {
      let cTy = checkExpr(ctx, ch);
      let uTy = unwrapNewtype(ctx, cTy);
      let nmLen = s0Alloc(4);
      if (isStringType(ctx, cTy)) {
        let nm = makeChkSbCallName(sbPfx, 13, 97, 112, 112, 101, 110, 100, 0, 0, 0, 0, 6, nmLen);
        stmtCall = makeChkCall2(nm, load<i32>(nmLen), makeChkIdent(tmpPtr, tmpLen, cn.line, cn.col), ch, cn.line, cn.col);
      } else if (uTy == TY_STR || uTy == TY_PTR_U8) {
        let nm1 = s0ChkJoin(sbPfx, 13, s0ChkLitStr(97, 112, 112, 101, 110, 100, 67, 83, 116, 114, 10), 10, nmLen);
        let nm = s0ChkJoin(nm1, load<i32>(nmLen), s0ChkLitStr(105, 110, 103, 0, 0, 0, 0, 0, 0, 0, 3), 3, nmLen);
        stmtCall = makeChkCall2(nm, load<i32>(nmLen), makeChkIdent(tmpPtr, tmpLen, cn.line, cn.col), ch, cn.line, cn.col);
      } else if (uTy == TY_BOOL) {
        let nm = makeChkSbCallName(sbPfx, 13, 97, 112, 112, 101, 110, 100, 66, 111, 111, 108, 10, nmLen);
        stmtCall = makeChkCall2(nm, load<i32>(nmLen), makeChkIdent(tmpPtr, tmpLen, cn.line, cn.col), ch, cn.line, cn.col);
      } else if (uTy == TY_I64) {
        let nm = makeChkSbCallName(sbPfx, 13, 97, 112, 112, 101, 110, 100, 73, 54, 52, 0, 9, nmLen);
        stmtCall = makeChkCall2(nm, load<i32>(nmLen), makeChkIdent(tmpPtr, tmpLen, cn.line, cn.col), ch, cn.line, cn.col);
      } else if (uTy == TY_U64 || uTy == TY_U32 || uTy == TY_USIZE) {
        let nm1 = s0ChkJoin(bbPfx, 11, s0ChkLitStr(119, 114, 105, 116, 101, 68, 101, 99, 105, 109, 10), 10, nmLen);
        let nm = s0ChkJoin(nm1, load<i32>(nmLen), s0ChkLitStr(97, 108, 85, 54, 52, 0, 0, 0, 0, 0, 5), 5, nmLen);
        let mem = newNode(NK_MEMBER, cn.line, cn.col);
        changetype<AstNode>(mem).left = makeChkIdent(tmpPtr, tmpLen, cn.line, cn.col);
        changetype<AstNode>(mem).namePtr = bufField;
        changetype<AstNode>(mem).nameLen = 6;
        let valArg: usize = ch;
        if (uTy != TY_U64) {
          let u64Ty = newNode(NK_TYPE_NAMED, cn.line, cn.col);
          changetype<AstNode>(u64Ty).namePtr = s0ChkLitStr(117, 54, 52, 0, 0, 0, 0, 0, 0, 0, 3);
          changetype<AstNode>(u64Ty).nameLen = 3;
          let cp = newNode(NK_CAST, cn.line, cn.col);
          changetype<AstNode>(cp).left = ch;
          changetype<AstNode>(cp).typeNode = u64Ty;
          valArg = cp;
        }
        stmtCall = makeChkCall2(nm, load<i32>(nmLen), mem, valArg, cn.line, cn.col);
      } else if (uTy == TY_F64 || uTy == TY_F32) {
        let nm = makeChkSbCallName(sbPfx, 13, 97, 112, 112, 101, 110, 100, 70, 54, 52, 0, 9, nmLen);
        let dArg = newNode(NK_INT, cn.line, cn.col);
        changetype<AstNode>(dArg).intVal = 6;
        changetype<AstNode>(dArg).intVal64 = 6 as i64;
        stmtCall = makeChkCall3(nm, load<i32>(nmLen), makeChkIdent(tmpPtr, tmpLen, cn.line, cn.col), ch, dArg, cn.line, cn.col);
      } else {
        let nm = makeChkSbCallName(sbPfx, 13, 97, 112, 112, 101, 110, 100, 73, 51, 50, 0, 9, nmLen);
        stmtCall = makeChkCall2(nm, load<i32>(nmLen), makeChkIdent(tmpPtr, tmpLen, cn.line, cn.col), ch, cn.line, cn.col);
      }
    }
    if (stmtCall != 0) {
      let es = newNode(NK_EXPR_STMT, cn.line, cn.col);
      changetype<AstNode>(es).left = stmtCall;
      appendChild(blkPtr, es);
    }
    ch = nxt;
  }

  // Final expression: StringBuffer_view(__cksbN)
  let vwLen = s0Alloc(4);
  let vwNm = makeChkSbCallName(sbPfx, 13, 118, 105, 101, 119, 0, 0, 0, 0, 0, 0, 4, vwLen);
  appendChild(blkPtr, makeChkCall1(vwNm, load<i32>(vwLen), makeChkIdent(tmpPtr, tmpLen, ln, cl), ln, cl));

  // Replace node in-place with the lowered NK_BLOCK and check it!
  node.kind = NK_BLOCK;
  node.left = 0;
  node.right = 0;
  node.extra = 0;
  node.firstChild = changetype<AstNode>(blkPtr).firstChild;
  return checkExpr(ctx, exprPtr);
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
  // Allow usize / null (i32) <-> struct/class pointer in low-level & managed code
  if (expected == TY_USIZE && isStructId(actual)) return true;
  if (isStructId(expected) && (actual == TY_USIZE || actual == TY_I32)) return true;
  return false;
}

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
  // usize / isize
  if (chkMatchLit(p, l, 117, 115, 105, 122, 101, 0, 0, 0, 0, 0, 5)) return TY_USIZE;
  if (chkMatchLit(p, l, 105, 115, 105, 122, 101, 0, 0, 0, 0, 0, 5)) return TY_I32;
  // Slice -> built-in Slice struct if registered, else TY_USIZE
  if (chkMatchLit(p, l, 83, 108, 105, 99, 101, 0, 0, 0, 0, 0, 5)) {
    let slSt = findStruct(ctx, p, l);
    if (slSt != 0) return TY_STRUCT_BASE + changetype<StructInfo>(slSt).id;
    return TY_USIZE;
  }
  // Fn
  if (chkMatchLit(p, l, 70, 110, 0, 0, 0, 0, 0, 0, 0, 0, 2)) return TY_USIZE;

  let ntPtr = findNewtype(ctx, p, l);
  if (ntPtr != 0) {
    let nt = changetype<NewtypeInfo>(ntPtr);
    if (nt.baseType == 0 && nt.typeNode != 0) {
      nt.baseType = -1;
      let bt: i32 = resolveTypeNode(ctx, nt.typeNode);
      nt.baseType = (bt if bt != 0 else TY_I32);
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
  if (ty == TY_U8 || ty == TY_I8) return 1;
  if (ty == TY_U16 || ty == TY_I16) return 2;
  if (ty == TY_F64 || ty == TY_I64 || ty == TY_U64) return 8;
  if (ty == TY_VOID) return 0;
  return 4;
}

function pushArgType(ctx: CheckContext, ty: i32): void {
  let idx: i32 = ctx.argTypesTop;
  ctx.argTypesTop += 1;
  if (idx >= ctx.argTypesCap) {
    let newCap: i32 = (ctx.argTypesCap * 2 if ctx.argTypesCap > 0 else 256);
    while (newCap <= idx) newCap = newCap * 2;
    let newPtr: usize = s0Alloc(newCap * 4);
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

function addLocal(ctx: CheckContext, namePtr: usize, nameLen: i32, typeId: i32, defBlock: i32): i32 {
  let idx = ctx.localCount;
  ctx.localCount += 1;
  if (ctx.localTypesPtr != 0) {
    if (idx >= ctx.localTypesCap) {
      let newCap = (ctx.localTypesCap * 2 if ctx.localTypesCap > 0 else 256);
      while (newCap <= idx) newCap = newCap * 2;
      let newPtr = s0Alloc(newCap * 4);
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
  let lPtr = s0Alloc(sizeof(LocalInfo));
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
  while (ctx.firstLambda != 0) {
    let lm = changetype<S0LocalLambda>(ctx.firstLambda);
    if (lm.depth < depth) break;
    ctx.firstLambda = lm.next;
  }
}

function s0LambdaUsesIdent(nodePtr: usize, namePtr: usize, nameLen: i32): bool {
  if (nodePtr == 0) return false;
  let n = changetype<AstNode>(nodePtr);
  if (n.kind == NK_IDENT) {
    return sliceEq(n.namePtr, n.nameLen, namePtr, nameLen);
  }
  if (n.kind == NK_MEMBER) {
    return s0LambdaUsesIdent(n.left, namePtr, nameLen);
  }
  if (s0LambdaUsesIdent(n.left, namePtr, nameLen)) return true;
  if (s0LambdaUsesIdent(n.right, namePtr, nameLen)) return true;
  if (s0LambdaUsesIdent(n.extra, namePtr, nameLen)) return true;
  let ch = n.firstChild;
  while (ch != 0) {
    if (s0LambdaUsesIdent(ch, namePtr, nameLen)) return true;
    ch = changetype<AstNode>(ch).next;
  }
  return false;
}

function s0LambdaHasParam(paramHead: usize, namePtr: usize, nameLen: i32): bool {
  let cur = paramHead;
  while (cur != 0) {
    let p = changetype<AstNode>(cur);
    if (sliceEq(p.namePtr, p.nameLen, namePtr, nameLen)) return true;
    cur = p.next;
  }
  return false;
}

function s0LambdaHasCap(capHead: usize, namePtr: usize, nameLen: i32): bool {
  let cur = capHead;
  while (cur != 0) {
    let c = changetype<S0LambdaCap>(cur);
    if (sliceEq(c.namePtr, c.nameLen, namePtr, nameLen)) return true;
    cur = c.next;
  }
  return false;
}

function findLocalLambda(ctx: CheckContext, namePtr: usize, nameLen: i32): usize {
  let cur = ctx.firstLambda;
  while (cur != 0) {
    let lm = changetype<S0LocalLambda>(cur);
    if (sliceEq(lm.namePtr, lm.nameLen, namePtr, nameLen)) return cur;
    cur = lm.next;
  }
  return 0;
}

function hoistLocalLambda(ctx: CheckContext, letNode: AstNode, lamPtr: usize): void {
  let lam = changetype<AstNode>(lamPtr);
  let capHead: usize = 0;
  let capTail: usize = 0;
  let locPtr = ctx.firstLocal;
  while (locPtr != 0) {
    let loc = changetype<LocalInfo>(locPtr);
    if (
      !s0LambdaHasParam(lam.firstChild, loc.namePtr, loc.nameLen) &&
      !s0LambdaHasCap(capHead, loc.namePtr, loc.nameLen) &&
      s0LambdaUsesIdent(lam.right, loc.namePtr, loc.nameLen)
    ) {
      let cPtr = s0Alloc(sizeof(S0LambdaCap));
      let c = changetype<S0LambdaCap>(cPtr);
      c.namePtr = loc.namePtr;
      c.nameLen = loc.nameLen;
      c.localIdx = loc.localIdx;
      c.typeId = loc.typeId;
      c.next = 0;
      if (capTail == 0) {
        capHead = cPtr;
        capTail = cPtr;
      } else {
        changetype<S0LambdaCap>(capTail).next = cPtr;
        capTail = cPtr;
      }
    }
    locPtr = loc.next;
  }

  let fnPtr = newNode(NK_FN, letNode.line, letNode.col);
  let fnNode = changetype<AstNode>(fnPtr);
  let lenOut = s0Alloc(4);
  ctx.lambdaCounter += 1;
  fnNode.namePtr = s0ChkFreshName(108, 109, lenOut); // "__cklm<N>"
  fnNode.nameLen = load<i32>(lenOut);
  fnNode.op = 0;
  fnNode.firstChild = lam.firstChild;

  let cap = capHead;
  while (cap != 0) {
    let c = changetype<S0LambdaCap>(cap);
    let pPtr = newNode(NK_PARAM, letNode.line, letNode.col);
    let p = changetype<AstNode>(pPtr);
    p.namePtr = c.namePtr;
    p.nameLen = c.nameLen;
    p.typeNode = 0;
    p.resolvedType = c.typeId;
    appendChild(fnPtr, pPtr);
    cap = c.next;
  }

  fnNode.extra = lam.typeNode;
  if (lam.right != 0 && changetype<AstNode>(lam.right).kind == NK_BLOCK) {
    fnNode.right = lam.right;
  } else {
    let blkPtr = newNode(NK_BLOCK, letNode.line, letNode.col);
    let retPtr = newNode(NK_RETURN, letNode.line, letNode.col);
    changetype<AstNode>(retPtr).left = lam.right;
    appendChild(blkPtr, retPtr);
    fnNode.right = blkPtr;
  }

  appendChild(ctx.progPtr, fnPtr);
  registerFnInfo(ctx, fnPtr, ctx.nextFnIdx, 0);
  ctx.nextFnIdx += 1;

  let lmPtr = s0Alloc(sizeof(S0LocalLambda));
  let lm = changetype<S0LocalLambda>(lmPtr);
  lm.namePtr = letNode.namePtr;
  lm.nameLen = letNode.nameLen;
  lm.fnInfoPtr = ctx.firstFn;
  lm.firstCap = capHead;
  lm.depth = ctx.scopeDepth;
  lm.next = ctx.firstLambda;
  ctx.firstLambda = lmPtr;

  letNode.kind = NK_BLOCK;
  letNode.firstChild = 0;
  letNode.right = 0;
  letNode.typeNode = 0;
}

function checkBuiltinCall(ctx: CheckContext, node: AstNode, cp: usize, cl: i32): i32 {
  // load / volatileLoad
  if (
    chkMatchLit(cp, cl, 108, 111, 97, 100, 0, 0, 0, 0, 0, 0, 4) ||
    (cl == 12 &&
      chkMatchLit(cp, 8, 118, 111, 108, 97, 116, 105, 108, 101, 0, 0, 8) &&
      chkMatchLit(cp + 8, 4, 76, 111, 97, 100, 0, 0, 0, 0, 0, 0, 4))
  ) {
    let ty = resolveTypeNode(ctx, node.extra);
    node.resolvedIdx = -2; // builtin load
    node.resolvedType = unwrapPhysicalType(ctx, ty);
    return ty;
  }
  // store / volatileStore
  if (
    chkMatchLit(cp, cl, 115, 116, 111, 114, 101, 0, 0, 0, 0, 0, 5) ||
    (cl == 13 &&
      chkMatchLit(cp, 8, 118, 111, 108, 97, 116, 105, 108, 101, 0, 0, 8) &&
      chkMatchLit(cp + 8, 5, 83, 116, 111, 114, 101, 0, 0, 0, 0, 0, 5))
  ) {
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
    let ty = (resolveTypeNode(ctx, node.extra) if node.extra != 0 else TY_I32);
    node.resolvedIdx = -20;
    node.resolvedType = unwrapPhysicalType(ctx, ty);
    return ty;
  }
  // atomicStore<T>(ptr, val, order) -> -21
  if (cl == 11 && chkMatchLit(cp, 6, 97, 116, 111, 109, 105, 99, 0, 0, 0, 0, 6) && chkMatchLit(cp + 6, 5, 83, 116, 111, 114, 101, 0, 0, 0, 0, 0, 5)) {
    let ty = (resolveTypeNode(ctx, node.extra) if node.extra != 0 else TY_I32);
    node.resolvedIdx = -21;
    node.resolvedType = TY_VOID;
    if (node.extra != 0) changetype<AstNode>(node.extra).resolvedType = unwrapPhysicalType(ctx, ty);
    return TY_VOID;
  }
  // atomicCas<T>(ptr, expected, desired, order) -> -22
  if (chkMatchLit(cp, cl, 97, 116, 111, 109, 105, 99, 67, 97, 115, 0, 9)) {
    let ty = (resolveTypeNode(ctx, node.extra) if node.extra != 0 else TY_I32);
    node.resolvedIdx = -22;
    node.resolvedType = unwrapPhysicalType(ctx, ty);
    return ty;
  }
  // atomicAdd<T>(ptr, val, order) -> -23, atomicSub<T> -> -49, atomicOr<T> -> -47
  if (chkMatchLit(cp, cl, 97, 116, 111, 109, 105, 99, 65, 100, 100, 0, 9)) {
    let ty = (resolveTypeNode(ctx, node.extra) if node.extra != 0 else TY_I32);
    node.resolvedIdx = -23;
    node.resolvedType = unwrapPhysicalType(ctx, ty);
    return ty;
  }
  if (chkMatchLit(cp, cl, 97, 116, 111, 109, 105, 99, 83, 117, 98, 0, 9)) {
    let ty = (resolveTypeNode(ctx, node.extra) if node.extra != 0 else TY_I32);
    node.resolvedIdx = -49;
    node.resolvedType = unwrapPhysicalType(ctx, ty);
    return ty;
  }
  if (chkMatchLit(cp, cl, 97, 116, 111, 109, 105, 99, 79, 114, 0, 0, 8)) {
    let ty = (resolveTypeNode(ctx, node.extra) if node.extra != 0 else TY_I32);
    node.resolvedIdx = -47;
    node.resolvedType = unwrapPhysicalType(ctx, ty);
    return ty;
  }
  // atomicWait32(ptr, expected, timeout) -> -25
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
  // atomicExchange<T>(ptr, val, order) -> -45
  if (cl == 14 && chkMatchLit(cp, 6, 97, 116, 111, 109, 105, 99, 0, 0, 0, 0, 6) && chkMatchLit(cp + 6, 8, 69, 120, 99, 104, 97, 110, 103, 101, 0, 0, 8)) {
    let ty = (resolveTypeNode(ctx, node.extra) if node.extra != 0 else TY_I32);
    node.resolvedIdx = -45;
    node.resolvedType = unwrapPhysicalType(ctx, ty);
    return ty;
  }
  // callIndirect1(fnPtr, arg) -> -55 (Stage-0 single-threaded no-op stub for unused rc dtor paths)
  if (cl == 13 && chkMatchLit(cp, 10, 99, 97, 108, 108, 73, 110, 100, 105, 114, 101, 10) && chkMatchLit(cp + 10, 3, 99, 116, 49, 0, 0, 0, 0, 0, 0, 0, 3)) {
    node.resolvedIdx = -55;
    node.resolvedType = TY_VOID;
    return TY_VOID;
  }
  // threadId() -> -54
  if (chkMatchLit(cp, cl, 116, 104, 114, 101, 97, 100, 73, 100, 0, 0, 8)) {
    node.resolvedIdx = -54;
    node.resolvedType = TY_I32;
    return TY_I32;
  }
  // __stackAlloc(bytes) -> -89 (Stage-0 single-threaded bump allocation)
  if (
    cl == 12 &&
    chkMatchLit(cp, 7, 95, 95, 115, 116, 97, 99, 107, 0, 0, 0, 7) &&
    chkMatchLit(cp + 7, 5, 65, 108, 108, 111, 99, 0, 0, 0, 0, 0, 5)
  ) {
    if (node.firstChild != 0) {
      let _at = checkExpr(ctx, node.firstChild);
    }
    node.resolvedIdx = -89;
    node.resolvedType = TY_USIZE;
    return TY_USIZE;
  }
  // Scalar hardware floating-point math intrinsics (-140..-157)
  if (cl >= 6 && (chkMatchLit(cp, 3, 102, 54, 52, 0, 0, 0, 0, 0, 0, 0, 3) || chkMatchLit(cp, 3, 102, 51, 50, 0, 0, 0, 0, 0, 0, 0, 3))) {
    let isF64Math = chkMatchLit(cp, 3, 102, 54, 52, 0, 0, 0, 0, 0, 0, 0, 3);
    let baseMathId = (-140 if isF64Math else -149);
    let retMathTy = (TY_F64 if isF64Math else TY_F32);
    let sp = cp + 3;
    let sl = cl - 3;
    let mathId = 0;
    if (chkMatchLit(sp, sl, 83, 113, 114, 116, 0, 0, 0, 0, 0, 0, 4)) mathId = baseMathId;
    else if (chkMatchLit(sp, sl, 70, 108, 111, 111, 114, 0, 0, 0, 0, 0, 5)) mathId = baseMathId - 1;
    else if (chkMatchLit(sp, sl, 67, 101, 105, 108, 0, 0, 0, 0, 0, 0, 4)) mathId = baseMathId - 2;
    else if (chkMatchLit(sp, sl, 78, 101, 97, 114, 101, 115, 116, 0, 0, 0, 7)) mathId = baseMathId - 3;
    else if (chkMatchLit(sp, sl, 84, 114, 117, 110, 99, 0, 0, 0, 0, 0, 5)) mathId = baseMathId - 4;
    else if (chkMatchLit(sp, sl, 65, 98, 115, 0, 0, 0, 0, 0, 0, 0, 3)) mathId = baseMathId - 5;
    else if (chkMatchLit(sp, sl, 77, 105, 110, 0, 0, 0, 0, 0, 0, 0, 3)) mathId = baseMathId - 6;
    else if (chkMatchLit(sp, sl, 77, 97, 120, 0, 0, 0, 0, 0, 0, 0, 3)) mathId = baseMathId - 7;
    else if (chkMatchLit(sp, sl, 67, 111, 112, 121, 115, 105, 103, 110, 0, 0, 8)) mathId = baseMathId - 8;
    if (mathId != 0) {
      let ac = node.firstChild;
      while (ac != 0) {
        let _at = checkExpr(ctx, ac);
        ac = changetype<AstNode>(ac).next;
      }
      node.resolvedIdx = mathId;
      node.resolvedType = retMathTy;
      return retMathTy;
    }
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
  return -1;
}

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
  if (k == NK_FSTR) {
    return checkFstrExpr(ctx, exprPtr);
  }
  if (k == NK_STR) {
    let curStr = ctx.firstStr;
    while (curStr != 0) {
      let existing = changetype<StrEntry>(curStr);
      if (sliceEq(existing.ptr, existing.len, node.namePtr, node.nameLen)) {
        node.resolvedIdx = existing.offset;
        node.resolvedType = TY_STR;
        return TY_STR;
      }
      curStr = existing.next;
    }
    let offset = 1024 + ctx.dataLen;
    let sPtr = s0Alloc(sizeof(StrEntry));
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
    node.intVal = (1 if ok else 0);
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
      let derefTy = ptrElemType( (ut if isNewtypeId(t) else t));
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
        let elemSize = (target.resolvedIdx if target.resolvedIdx > 0 else 4);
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
      if (ut == TY_F64 || ut == TY_F32 || ut == TY_VOID || ut == TY_STR || isStructId(ut) || isTypedPtr(ut)) {
        checkErrorCode(node, CERR_INVALID_OP, 0, t);
      }
    } else if (node.op == TK_MINUS) {
      if (ut == TY_VOID || ut == TY_BOOL || ut == TY_STR || isStructId(ut) || isPtrType(ut)) {
        checkErrorCode(node, CERR_INVALID_OP, 0, t);
      } else if (!isNewtypeId(t) && node.left != 0 && changetype<AstNode>(node.left).kind == NK_INT && changetype<AstNode>(node.left).op == 0) {
        let inner = changetype<AstNode>(node.left);
        let iv64: i64 = (inner.intVal64 if (inner.intVal64 as i32) == inner.intVal else (inner.intVal as i64));
        let neg64: i64 = (0 as i64) - iv64;
        node.kind = NK_INT;
        node.op = 0;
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
    // C++ / MATLAB struct operator overloading: `StructName__opAdd/Sub/Mul/Div(lhs, rhs)`
    if (isStructId(ult) && (op == TK_PLUS || op == TK_MINUS || op == TK_STAR || op == TK_SLASH)) {
      let stPtr = findStructById(ctx, ult - TY_STRUCT_BASE);
      if (stPtr != 0) {
        let stInfo = changetype<StructInfo>(stPtr);
        let opNameLen = stInfo.nameLen + 7;
        let opBuf = s0Alloc(opNameLen + 1);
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
    // String / String `==` and `!=` sugar (with string literal coercion on either side)
    if (
      (op == TK_EQEQ || op == TK_NEQ) &&
      !isNullLiteral(node.left) &&
      !isNullLiteral(node.right) &&
      (isStringType(ctx, lt) || isStringType(ctx, rt))
    ) {
      let svTy: i32 = (lt if isStringType(ctx, lt) else rt);
      if (isStringType(ctx, svTy)) {
        let cl = tryCoerceStrLitToString(ctx, node.left, svTy);
        if (cl != 0) { lt = cl; ult = unwrapNewtype(ctx, lt); }
        let cr = tryCoerceStrLitToString(ctx, node.right, svTy);
        if (cr != 0) { rt = cr; urt = unwrapNewtype(ctx, rt); }
        if (isStringType(ctx, lt) && isStringType(ctx, rt)) {
          let eqFnPtr = findStringEqualsFn(ctx);
          if (eqFnPtr != 0) {
            let eqFn = changetype<FnInfo>(eqFnPtr);
            let idPtr = newNode(NK_IDENT, node.line, node.col);
            changetype<AstNode>(idPtr).namePtr = eqFn.namePtr;
            changetype<AstNode>(idPtr).nameLen = eqFn.nameLen;
            let lhsPtr = node.left;
            let rhsPtr = node.right;
            changetype<AstNode>(lhsPtr).next = rhsPtr;
            changetype<AstNode>(rhsPtr).next = 0;
            if (op == TK_EQEQ) {
              node.kind = NK_CALL;
              node.left = idPtr;
              node.right = 0;
              node.firstChild = lhsPtr;
              node.resolvedIdx = eqFn.wasmIdx;
              node.resolvedType = TY_BOOL;
            } else {
              let callPtr = newNode(NK_CALL, node.line, node.col);
              changetype<AstNode>(callPtr).left = idPtr;
              changetype<AstNode>(callPtr).firstChild = lhsPtr;
              changetype<AstNode>(callPtr).resolvedIdx = eqFn.wasmIdx;
              changetype<AstNode>(callPtr).resolvedType = TY_BOOL;
              node.kind = NK_UNARY;
              node.op = TK_BANG;
              node.left = callPtr;
              node.right = 0;
              node.resolvedType = TY_BOOL;
            }
            return TY_BOOL;
          }
        }
      }
    }
    let isLog: bool = op == TK_ANDAND || op == TK_OROR;
    if (ult == TY_VOID || urt == TY_VOID) {
      checkErrorCode(node, CERR_TYPE_MISMATCH, (urt if ult == TY_VOID else ult), TY_VOID);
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
        let maxBits: i32 = (64 if (ult == TY_I64 || ult == TY_U64) else 32);
        if (rNode.kind == NK_INT) {
          let rVal64: i64 = (rNode.intVal64 if (rNode.intVal64 as i32) == rNode.intVal else (rNode.intVal as i64));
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
        let strNullCmp: bool = (
          (ult == TY_STR && isNullLiteral(node.right)) ||
          (urt == TY_STR && isNullLiteral(node.left))
        );
        if (!strNullCmp && ((ult == TY_STR && urt != TY_STR && !isPtrType(urt)) || (urt == TY_STR && ult != TY_STR && !isPtrType(ult)))) {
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
        checkErrorCode(node, CERR_INVALID_OP, 0, (lt if isStructId(ult) else rt));
      }
    }
    let opTy = unwrapPhysicalType(ctx, ult);
    if (ult == TY_F64 || urt == TY_F64) opTy = TY_F64;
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
      (opTy == TY_F64 || opTy == TY_F32) &&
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
    if (isStringType(ctx, tt) && changetype<AstNode>(node.extra).kind == NK_STR) {
      let c = tryCoerceStrLitToString(ctx, node.extra, tt);
      if (c != 0) et = c;
    } else if (isStringType(ctx, et) && changetype<AstNode>(node.right).kind == NK_STR) {
      let c = tryCoerceStrLitToString(ctx, node.right, et);
      if (c != 0) tt = c;
    }
    let uTt = unwrapNewtype(ctx, tt);
    let uEt = unwrapNewtype(ctx, et);
    if (
      (isNullLiteral(node.right) && (isStructId(uEt) || isPtrType(uEt) || uEt == TY_STR)) ||
      (
        tt == TY_I32 &&
        (isStructId(uEt) || isPtrType(uEt)) &&
        changetype<AstNode>(node.right).kind == NK_INT &&
        changetype<AstNode>(node.right).intVal == 0 &&
        ((changetype<AstNode>(node.right).intVal64 as i32) != 0 || changetype<AstNode>(node.right).intVal64 == (0 as i64))
      )
    ) {
      tt = et;
    } else if (
      (isNullLiteral(node.extra) && (isStructId(uTt) || isPtrType(uTt) || uTt == TY_STR)) ||
      (
        et == TY_I32 &&
        (isStructId(uTt) || isPtrType(uTt)) &&
        changetype<AstNode>(node.extra).kind == NK_INT &&
        changetype<AstNode>(node.extra).intVal == 0 &&
        ((changetype<AstNode>(node.extra).intVal64 as i32) != 0 || changetype<AstNode>(node.extra).intVal64 == (0 as i64))
      )
    ) {
      et = tt;
    } else if (node.op == 1 && isNullLiteral(node.extra)) {
      let extraN = changetype<AstNode>(node.extra);
      if (uTt == TY_F64 || uTt == TY_F32) {
        extraN.kind = NK_FLOAT;
        extraN.floatVal = 0.0;
        extraN.resolvedType = uTt;
      } else if (uTt == TY_I64 || uTt == TY_U64) {
        extraN.resolvedType = uTt;
      }
      et = tt;
    } else if (
      (uTt == TY_I64 || uTt == TY_U64) &&
      (uEt == TY_I32 || uEt == TY_U32 || uEt == TY_I8 || uEt == TY_U8 || uEt == TY_I16 || uEt == TY_U16 || uEt == TY_USIZE)
    ) {
      let extraN = changetype<AstNode>(node.extra);
      if (extraN.kind == NK_INT) extraN.resolvedType = uTt;
      et = tt;
    } else if (
      (uEt == TY_I64 || uEt == TY_U64) &&
      (uTt == TY_I32 || uTt == TY_U32 || uTt == TY_I8 || uTt == TY_U8 || uTt == TY_I16 || uTt == TY_U16 || uTt == TY_USIZE)
    ) {
      let rightN = changetype<AstNode>(node.right);
      if (rightN.kind == NK_INT) rightN.resolvedType = uEt;
      tt = et;
    } else if (uTt == TY_F64 && uEt == TY_F32) {
      et = tt;
    } else if (uTt == TY_F32 && uEt == TY_F64) {
      tt = et;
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
    let coercedR = tryCoerceStrLitToString(ctx, node.right, lt);
    if (coercedR != 0) rt = coercedR;
    if (ctx.inSymBlock == 0 && !isCompatibleType(ctx, lt, rt) && !(isNullLiteral(node.right) && isNullableType(ctx, lt))) {
      checkErrorCode(node, CERR_TYPE_MISMATCH, lt, rt);
    } else {
      let uLt = unwrapNewtype(ctx, lt);
      let rNode = changetype<AstNode>(node.right);
      if ((uLt == TY_I64 || uLt == TY_U64) && rNode.kind == NK_INT) {
        rNode.resolvedType = unwrapPhysicalType(ctx, uLt);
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
        let qPtr = s0Alloc(qLen + 1);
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
        return (f.nominalTypeId if f.nominalTypeId != 0 else f.typeId);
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
      node.resolvedIdx = (changetype<StructInfo>(arrStPtr).size if arrStPtr != 0 else 4);
      node.resolvedType = arrTy;
      return arrTy;
    } else if (isPtrType(arrTy)) {
      elemTy = ptrElemType(arrTy);
    }
    node.resolvedIdx = typeByteSize(unwrapNewtype(ctx, elemTy));
    node.resolvedType = unwrapPhysicalType(ctx, elemTy);
    return elemTy;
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
    let elemSz: i32 = (8 if unwrapNewtype(ctx, elemTy) == TY_F64 else 4);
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
          let found = false;
          while (fPtr != 0) {
            let f = changetype<FieldInfo>(fPtr);
            if (sliceEq(f.namePtr, f.nameLen, prop.namePtr, prop.nameLen)) {
              prop.resolvedIdx = f.offset;
              prop.resolvedType = f.typeId;
              found = true;
              break;
            }
            fPtr = f.next;
          }
          if (!found) {
            checkErrorCode(prop, CERR_UNKNOWN_FIELD, 0, 0);
          }
          if (prop.right != 0) {
            checkExpr(ctx, prop.right);
            tryCoerceStrLitToString(ctx, prop.right, prop.resolvedType);
          }
        }
        pPtr = prop.next;
      }
      node.resolvedIdx = (st.size + 7) & ~7;
      node.resolvedType = TY_STRUCT_BASE + st.id;
      return node.resolvedType;
    } else {
      // Anonymous JSONiq record `{ a: 1, b: 2.0 }`
      let newStPtr = s0Alloc(sizeof(StructInfo));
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
          let fTy = (checkExpr(ctx, prop.right) if prop.right != 0 else TY_I32);
          if (prop.typeNode != 0) fTy = resolveTypeNode(ctx, prop.typeNode);
          let fSize = typeByteSize(unwrapNewtype(ctx, fTy));
          if (fSize > 1) offset = (offset + fSize - 1) & ~(fSize - 1);
          let physFTy = unwrapPhysicalType(ctx, fTy);
          prop.resolvedIdx = offset;
          prop.resolvedType = physFTy;

          let fInfoPtr = s0Alloc(sizeof(FieldInfo));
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
          sz = (gTargetPtrSize if isPtrType(baseTy) else typeByteSize(baseTy));
        } else if (chkMatchLit(arg0.namePtr, arg0.nameLen, 102, 54, 52, 0, 0, 0, 0, 0, 0, 0, 3) || chkMatchLit(arg0.namePtr, arg0.nameLen, 105, 54, 52, 0, 0, 0, 0, 0, 0, 0, 3) || chkMatchLit(arg0.namePtr, arg0.nameLen, 117, 54, 52, 0, 0, 0, 0, 0, 0, 0, 3)) {
          sz = 8;
        } else if (chkMatchLit(arg0.namePtr, arg0.nameLen, 105, 51, 50, 0, 0, 0, 0, 0, 0, 0, 3) || chkMatchLit(arg0.namePtr, arg0.nameLen, 117, 51, 50, 0, 0, 0, 0, 0, 0, 0, 3) || chkMatchLit(arg0.namePtr, arg0.nameLen, 102, 51, 50, 0, 0, 0, 0, 0, 0, 0, 3)) {
          sz = 4;
        } else if (chkMatchLit(arg0.namePtr, arg0.nameLen, 117, 115, 105, 122, 101, 0, 0, 0, 0, 0, 5) || chkMatchLit(arg0.namePtr, arg0.nameLen, 105, 115, 105, 122, 101, 0, 0, 0, 0, 0, 5)) {
          sz = gTargetPtrSize;
        } else if (chkMatchLit(arg0.namePtr, arg0.nameLen, 117, 56, 0, 0, 0, 0, 0, 0, 0, 0, 2) || chkMatchLit(arg0.namePtr, arg0.nameLen, 105, 56, 0, 0, 0, 0, 0, 0, 0, 0, 2) || chkMatchLit(arg0.namePtr, arg0.nameLen, 98, 111, 111, 108, 0, 0, 0, 0, 0, 0, 4)) {
          sz = 1;
        } else if (chkMatchLit(arg0.namePtr, arg0.nameLen, 105, 49, 54, 0, 0, 0, 0, 0, 0, 0, 3) || chkMatchLit(arg0.namePtr, arg0.nameLen, 117, 49, 54, 0, 0, 0, 0, 0, 0, 0, 3)) {
          sz = 2;
        } else {
          let vTy = unwrapNewtype(ctx, checkExpr(ctx, node.firstChild));
          if (isStructId(vTy)) {
            let vSt = findStructById(ctx, vTy - TY_STRUCT_BASE);
            sz = (changetype<StructInfo>(vSt).size if vSt != 0 else 4);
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
          sz = (changetype<StructInfo>(vSt).size if vSt != 0 else 4);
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
      let lamPtr = findLocalLambda(ctx, cp, cl);
      let fnPtr: usize = 0;
      if (lamPtr != 0) {
        let lam = changetype<S0LocalLambda>(lamPtr);
        let cap = lam.firstCap;
        while (cap != 0) {
          let c = changetype<S0LambdaCap>(cap);
          let aPtr = newNode(NK_IDENT, node.line, node.col);
          let a = changetype<AstNode>(aPtr);
          a.namePtr = c.namePtr;
          a.nameLen = c.nameLen;
          a.resolvedIdx = c.localIdx;
          a.resolvedType = unwrapPhysicalType(ctx, c.typeId);
          appendChild(exprPtr, aPtr);
          pushArgType(ctx, c.typeId);
          cap = c.next;
        }
        fnPtr = lam.fnInfoPtr;
      } else {
        fnPtr = findFn(ctx, cp, cl);
      }
      if (fnPtr == 0) {
        // Indirect call on a `Fn`-typed local variable (Stage-0 no-op stub for unused dtor paths)
        let fnLocal = findLocal(ctx, cp, cl);
        if (fnLocal != 0 && changetype<LocalInfo>(fnLocal).typeId == TY_USIZE) {
          ctx.argTypesTop = savedArgTop;
          node.resolvedIdx = -55;
          node.resolvedType = TY_VOID;
          return TY_VOID;
        }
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
        let pTy: i32 = (load<i32>(fnInfo.paramTypesPtr + ((ai * 4) as usize)) if fnInfo.paramTypesPtr != 0 && ai < fnInfo.paramCount else changetype<AstNode>(paramNodePtr).resolvedType);
        let cArgTy = tryCoerceStrLitToString(ctx, argNodePtr, pTy);
        if (cArgTy != 0) aTy = cArgTy;
        if (!isCompatibleType(ctx, pTy, aTy) && !(isNullLiteral(argNodePtr) && isNullableType(ctx, pTy))) {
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
      if (argNodePtr != 0) {
        checkErrorCode(callee, CERR_ARITY_MISMATCH, 0, 0);
      } else if (paramNodePtr != 0) {
        appendMissingDefaultArgs(ctx, node, fnInfo, paramNodePtr, savedArgTop);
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
          ctx.argTypesTop = savedArgTop;
          node.resolvedIdx = -31;
          node.resolvedType = TY_VOID;
          return TY_VOID;
        }
        let total = lhs.nameLen + 1 + callee.nameLen;
        let mPtr = s0Alloc(total + 1);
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
          callee.kind = NK_IDENT;
          callee.namePtr = mPtr;
          callee.nameLen = total;
          callee.left = 0;
          // Coerce string literal args and fill default params for static method calls
          let aP = node.firstChild;
          let pP = changetype<AstNode>(fnInfo.nodePtr).firstChild;
          let ai: i32 = 0;
          while (aP != 0 && pP != 0) {
            let pTy: i32 = (load<i32>(fnInfo.paramTypesPtr + ((ai * 4) as usize)) if fnInfo.paramTypesPtr != 0 && ai < fnInfo.paramCount else changetype<AstNode>(pP).resolvedType);
            tryCoerceStrLitToString(ctx, aP, pTy);
            aP = changetype<AstNode>(aP).next;
            pP = changetype<AstNode>(pP).next;
            ai += 1;
          }
          if (pP != 0) appendMissingDefaultArgs(ctx, node, fnInfo, pP, savedArgTop);
          ctx.argTypesTop = savedArgTop;
          node.resolvedIdx = fnInfo.wasmIdx;
          node.resolvedType = unwrapPhysicalType(ctx, fnInfo.retType);
          return fnInfo.retType;
        }
      }
      // Instance method call: obj.method(...) -> TypeName_method(obj, ...)
      let recvTy = unwrapNewtype(ctx, checkExpr(ctx, callee.left));
      if (isTypedPtr(recvTy)) recvTy = unwrapNewtype(ctx, ptrElemType(recvTy));
      // Resolve primitive extend method names (`i32_hash`, `i64_equals`, `u64_hash`, `usize_hash`)
      let primNamePtr: usize = 0;
      let primNameLen: i32 = 0;
      if (!isStructId(recvTy)) {
        if (recvTy == TY_I32) { primNamePtr = s0ChkLitStr(105, 51, 50, 0, 0, 0, 0, 0, 0, 0, 3); primNameLen = 3; }
        else if (recvTy == TY_I64) { primNamePtr = s0ChkLitStr(105, 54, 52, 0, 0, 0, 0, 0, 0, 0, 3); primNameLen = 3; }
        else if (recvTy == TY_U64) { primNamePtr = s0ChkLitStr(117, 54, 52, 0, 0, 0, 0, 0, 0, 0, 3); primNameLen = 3; }
        else if (recvTy == TY_U32) { primNamePtr = s0ChkLitStr(117, 51, 50, 0, 0, 0, 0, 0, 0, 0, 3); primNameLen = 3; }
        else if (recvTy == TY_USIZE) { primNamePtr = s0ChkLitStr(117, 115, 105, 122, 101, 0, 0, 0, 0, 0, 5); primNameLen = 5; }
      }
      if (isStructId(recvTy) || primNamePtr != 0) {
        let baseNamePtr = primNamePtr;
        let baseNameLen = primNameLen;
        if (isStructId(recvTy)) {
          let stPtr = findStructById(ctx, recvTy - TY_STRUCT_BASE);
          if (stPtr != 0) {
            let st = changetype<StructInfo>(stPtr);
            baseNamePtr = st.namePtr;
            baseNameLen = st.nameLen;
          }
        }
        if (baseNamePtr != 0) {
          let total = baseNameLen + 1 + callee.nameLen;
          let mPtr = s0Alloc(total + 1);
          let mi = 0;
          while (mi < baseNameLen) {
            store<u8>(mPtr + (mi as usize), load<u8>(baseNamePtr + (mi as usize)));
            mi += 1;
          }
          store<u8>(mPtr + (baseNameLen as usize), 95); // '_'
          mi = 0;
          while (mi < callee.nameLen) {
            store<u8>(mPtr + ((baseNameLen + 1 + mi) as usize), load<u8>(callee.namePtr + (mi as usize)));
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
            // Coerce string literal args and append default parameter values
            let aP = node.firstChild;
            let pP = changetype<AstNode>(fnInfo.nodePtr).firstChild;
            let ai: i32 = 0;
            while (aP != 0 && pP != 0) {
              let pTy: i32 = (load<i32>(fnInfo.paramTypesPtr + ((ai * 4) as usize)) if fnInfo.paramTypesPtr != 0 && ai < fnInfo.paramCount else changetype<AstNode>(pP).resolvedType);
              tryCoerceStrLitToString(ctx, aP, pTy);
              aP = changetype<AstNode>(aP).next;
              pP = changetype<AstNode>(pP).next;
              ai += 1;
            }
            if (pP != 0) appendMissingDefaultArgs(ctx, node, fnInfo, pP, savedArgTop);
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
      // Unresolved method / member call
      ctx.argTypesTop = savedArgTop;
      if (ctx.inSymBlock != 0) {
        node.resolvedIdx = -10;
        node.resolvedType = TY_F64;
        return TY_F64;
      }
      checkErrorCode(callee, CERR_UNDEFINED_FN, 0, 0);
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
    if (node.right != 0 && changetype<AstNode>(node.right).kind == NK_LAMBDA) {
      hoistLocalLambda(ctx, node, node.right);
      return;
    }
    let ty = TY_I32;
    let hasInit = node.right != 0;
    let initTy = TY_I32;
    if (hasInit) {
      initTy = checkExpr(ctx, node.right);
      ty = initTy;
    }
    if (node.typeNode != 0) {
      ty = resolveTypeNode(ctx, node.typeNode);
      if (hasInit) {
        let cInit = tryCoerceStrLitToString(ctx, node.right, ty);
        if (cInit != 0) initTy = cInit;
      }
      if (hasInit && !isCompatibleType(ctx, ty, initTy) && !(isNullLiteral(node.right) && isNullableType(ctx, ty))) {
        checkErrorCode(changetype<AstNode>(node.right), CERR_TYPE_MISMATCH, ty, initTy);
      }
      if (hasInit) {
        let initNode = changetype<AstNode>(node.right);
        let uTy = unwrapNewtype(ctx, ty);
        if ((uTy == TY_I64 || uTy == TY_U64) && initNode.kind == NK_INT) initNode.resolvedType = unwrapPhysicalType(ctx, uTy);
        else if (uTy == TY_F32 && initNode.kind == NK_FLOAT) initNode.resolvedType = TY_F32;
      }
    }
    let idx = addLocal(ctx, node.namePtr, node.nameLen, ty, ctx.curBlock);
    if (!hasInit) {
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
      if (ctx.inferRet == 0) {
        let cRt = tryCoerceStrLitToString(ctx, node.left, ctx.curRetType);
        if (cRt != 0) rt = cRt;
      }
      if (ctx.inferRet != 0) {
        if (ctx.inferredRetType == TY_VOID) {
          ctx.inferredRetType = rt;
        } else if (!isCompatibleType(ctx, ctx.inferredRetType, rt)) {
          checkErrorCode(changetype<AstNode>(node.left), CERR_RETURN_MISMATCH, ctx.inferredRetType, rt);
        }
      } else if (ctx.curRetType == TY_VOID) {
        checkErrorCode(node, CERR_VOID_RETURN, 0, rt);
      } else if (!isCompatibleType(ctx, ctx.curRetType, rt) && !(isNullLiteral(node.left) && isNullableType(ctx, ctx.curRetType))) {
        checkErrorCode(changetype<AstNode>(node.left), CERR_RETURN_MISMATCH, ctx.curRetType, rt);
      } else {
        let uRet = unwrapNewtype(ctx, ctx.curRetType);
        let lNode = changetype<AstNode>(node.left);
        if ((uRet == TY_I64 || uRet == TY_U64) && lNode.kind == NK_INT) {
          lNode.resolvedType = unwrapPhysicalType(ctx, uRet);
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
  if (k == NK_FOR_IN) {
    let ln = node.line;
    let cl = node.col;
    let iterPtr = node.left;
    let iterNode = changetype<AstNode>(iterPtr);
    let bodyPtr = node.right;
    let lenOut = s0Alloc(4);
    if (iterNode.kind == NK_RANGE) {
      let isIncl = iterNode.op == TK_DOTDOT_EQ;
      let hiPtr = s0ChkFreshName(104, 105, lenOut); // "__ckhiN"
      let hiLen = load<i32>(lenOut);
      let letHi = newNode(NK_LET, ln, cl);
      changetype<AstNode>(letHi).namePtr = hiPtr;
      changetype<AstNode>(letHi).nameLen = hiLen;
      changetype<AstNode>(letHi).right = iterNode.right;

      let letVar = newNode(NK_LET, ln, cl);
      changetype<AstNode>(letVar).namePtr = node.namePtr;
      changetype<AstNode>(letVar).nameLen = node.nameLen;
      changetype<AstNode>(letVar).right = iterNode.left;

      let cond = newNode(NK_BINARY, ln, cl);
      changetype<AstNode>(cond).op = (TK_LTE if isIncl else TK_LT);
      changetype<AstNode>(cond).left = makeChkIdent(node.namePtr, node.nameLen, ln, cl);
      changetype<AstNode>(cond).right = makeChkIdent(hiPtr, hiLen, ln, cl);

      let one = newNode(NK_INT, ln, cl);
      changetype<AstNode>(one).intVal = 1;
      changetype<AstNode>(one).intVal64 = 1 as i64;
      let step = newNode(NK_ASSIGN, ln, cl);
      changetype<AstNode>(step).op = TK_PLUSEQ;
      changetype<AstNode>(step).left = makeChkIdent(node.namePtr, node.nameLen, ln, cl);
      changetype<AstNode>(step).right = one;

      let forNode = newNode(NK_FOR, ln, cl);
      changetype<AstNode>(forNode).extra = letVar;
      changetype<AstNode>(forNode).left = cond;
      changetype<AstNode>(forNode).right = step;
      changetype<AstNode>(forNode).firstChild = bodyPtr;

      node.kind = NK_BLOCK;
      node.left = 0; node.right = 0; node.extra = 0; node.firstChild = 0;
      appendChild(stmtPtr, letHi);
      appendChild(stmtPtr, forNode);
      checkStmt(ctx, stmtPtr);
      return;
    }
    // Indexable container: struct with `.len` and `.data` (Vector, String, ByteBuffer, custom) or `.len` + `.get(i)`
    let cTy = unwrapNewtype(ctx, checkExpr(ctx, iterPtr));
    if (isTypedPtr(cTy)) cTy = unwrapNewtype(ctx, ptrElemType(cTy));
    if (isStructId(cTy)) {
      let stPtr = findStructById(ctx, cTy - TY_STRUCT_BASE);
      if (stPtr != 0) {
        let lenStr = s0ChkLitStr(108, 101, 110, 0, 0, 0, 0, 0, 0, 0, 3);
        let dataStr = s0ChkLitStr(100, 97, 116, 97, 0, 0, 0, 0, 0, 0, 4);
        let hasLen = findStructField(stPtr, lenStr, 3) != 0;
        let hasData = findStructField(stPtr, dataStr, 4) != 0;
        if (hasLen) {
          let cPtr = s0ChkFreshName(99, 110, lenOut); // "__ckcnN"
          let cLen = load<i32>(lenOut);
          let nPtr = s0ChkFreshName(108, 110, lenOut); // "__cklnN"
          let nLen = load<i32>(lenOut);
          let iPtr = s0ChkFreshName(105, 120, lenOut); // "__ckixN"
          let iLen = load<i32>(lenOut);

          let letC = newNode(NK_LET, ln, cl);
          changetype<AstNode>(letC).namePtr = cPtr;
          changetype<AstNode>(letC).nameLen = cLen;
          changetype<AstNode>(letC).right = iterPtr;

          let memLen = newNode(NK_MEMBER, ln, cl);
          changetype<AstNode>(memLen).left = makeChkIdent(cPtr, cLen, ln, cl);
          changetype<AstNode>(memLen).namePtr = lenStr;
          changetype<AstNode>(memLen).nameLen = 3;
          let letN = newNode(NK_LET, ln, cl);
          changetype<AstNode>(letN).namePtr = nPtr;
          changetype<AstNode>(letN).nameLen = nLen;
          changetype<AstNode>(letN).right = memLen;

          let zero = newNode(NK_INT, ln, cl);
          let letI = newNode(NK_LET, ln, cl);
          changetype<AstNode>(letI).namePtr = iPtr;
          changetype<AstNode>(letI).nameLen = iLen;
          changetype<AstNode>(letI).right = zero;

          let cond = newNode(NK_BINARY, ln, cl);
          changetype<AstNode>(cond).op = TK_LT;
          changetype<AstNode>(cond).left = makeChkIdent(iPtr, iLen, ln, cl);
          changetype<AstNode>(cond).right = makeChkIdent(nPtr, nLen, ln, cl);

          let one = newNode(NK_INT, ln, cl);
          changetype<AstNode>(one).intVal = 1;
          changetype<AstNode>(one).intVal64 = 1 as i64;
          let step = newNode(NK_ASSIGN, ln, cl);
          changetype<AstNode>(step).op = TK_PLUSEQ;
          changetype<AstNode>(step).left = makeChkIdent(iPtr, iLen, ln, cl);
          changetype<AstNode>(step).right = one;

          let elemExpr: usize = 0;
          if (hasData) {
            let memData = newNode(NK_MEMBER, ln, cl);
            changetype<AstNode>(memData).left = makeChkIdent(cPtr, cLen, ln, cl);
            changetype<AstNode>(memData).namePtr = dataStr;
            changetype<AstNode>(memData).nameLen = 4;
            let idx = newNode(NK_INDEX, ln, cl);
            changetype<AstNode>(idx).left = memData;
            changetype<AstNode>(idx).right = makeChkIdent(iPtr, iLen, ln, cl);
            elemExpr = idx;
          } else {
            let memGet = newNode(NK_MEMBER, ln, cl);
            changetype<AstNode>(memGet).left = makeChkIdent(cPtr, cLen, ln, cl);
            changetype<AstNode>(memGet).namePtr = s0ChkLitStr(103, 101, 116, 0, 0, 0, 0, 0, 0, 0, 3);
            changetype<AstNode>(memGet).nameLen = 3;
            let getCall = newNode(NK_CALL, ln, cl);
            changetype<AstNode>(getCall).left = memGet;
            appendChild(getCall, makeChkIdent(iPtr, iLen, ln, cl));
            elemExpr = getCall;
          }
          let letElem = newNode(NK_LET, ln, cl);
          changetype<AstNode>(letElem).namePtr = node.namePtr;
          changetype<AstNode>(letElem).nameLen = node.nameLen;
          changetype<AstNode>(letElem).right = elemExpr;

          let fBody = newNode(NK_BLOCK, ln, cl);
          appendChild(fBody, letElem);
          appendChild(fBody, bodyPtr);

          let forNode = newNode(NK_FOR, ln, cl);
          changetype<AstNode>(forNode).extra = letI;
          changetype<AstNode>(forNode).left = cond;
          changetype<AstNode>(forNode).right = step;
          changetype<AstNode>(forNode).firstChild = fBody;

          node.kind = NK_BLOCK;
          node.left = 0; node.right = 0; node.extra = 0; node.firstChild = 0;
          appendChild(stmtPtr, letC);
          appendChild(stmtPtr, letN);
          appendChild(stmtPtr, forNode);
          checkStmt(ctx, stmtPtr);
          return;
        }
      }
    }
    checkErrorCode(node, CERR_TYPE_MISMATCH, TY_USIZE, cTy);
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
}

function resolveDeclIsManaged(declPtr: usize): i32 {
  let decl = changetype<AstNode>(declPtr);
  let res: i32 = 0;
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

function registerFnInfo(ctx: CheckContext, declPtr: usize, fnIdx: i32, isDeclare: i32): void {
  let decl = changetype<AstNode>(declPtr);
  let fnPtr = s0Alloc(sizeof(FnInfo));
  let f = changetype<FnInfo>(fnPtr);
  f.namePtr = decl.namePtr;
  f.nameLen = decl.nameLen;
  f.isExport = decl.op & 1;
  f.isDeclare = isDeclare;
  if (isDeclare != 0) {
    f.extPtr = (decl.extPtr if decl.extLen > 0 else decl.namePtr);
    f.extLen = (decl.extLen if decl.extLen > 0 else decl.nameLen);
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
    let ptPtr = s0Alloc(pCount * 4);
    f.paramTypesPtr = ptPtr;
    let pi: i32 = 0;
    pPtr = decl.firstChild;
    while (pPtr != 0) {
      let pNode = changetype<AstNode>(pPtr);
      let pNom = (pNode.resolvedType if pNode.typeNode == 0 && pNode.resolvedType != 0 else resolveTypeNode(ctx, pNode.typeNode));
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

export function checkProgram(progPtr: usize): usize {
  return checkProgramWithSkip(progPtr, 0, 0);
}

export function checkProgramWithSkip(progPtr: usize, skipMaskPtr: usize, skipMaskLen: i32): usize {
  gErrCount = 0;
  gAccumulateErrors = 1;
  let ctxPtr = s0Alloc(sizeof(CheckContext));
  let ctx = changetype<CheckContext>(ctxPtr);
  ctx.structBuckets = s0Alloc(256 * 8);
  ctx.fnBuckets = s0Alloc(256 * 8);
  ctx.globalBuckets = s0Alloc(256 * 8);
  ctx.newtypeBuckets = s0Alloc(256 * 8);
  ctx.argTypesCap = 256;
  ctx.argTypesPtr = s0Alloc(1024);
  ctx.argTypesTop = 0;
  ctx.progPtr = progPtr;
  let prog = changetype<AstNode>(progPtr);

  // Pass 1a: Register built-in Slice struct + user newtypes, structs, classes, entities, and metaclasses
  let sliceName = s0ChkLitStr(83, 108, 105, 99, 101, 0, 0, 0, 0, 0, 5);
  let sliceStPtr = s0Alloc(sizeof(StructInfo));
  let sliceSt = changetype<StructInfo>(sliceStPtr);
  sliceSt.id = ctx.structCount;
  ctx.structCount += 1;
  sliceSt.namePtr = sliceName;
  sliceSt.nameLen = 5;
  sliceSt.size = 8;
  let slF0Ptr = s0Alloc(sizeof(FieldInfo));
  let slF0 = changetype<FieldInfo>(slF0Ptr);
  slF0.namePtr = s0ChkLitStr(100, 97, 116, 97, 0, 0, 0, 0, 0, 0, 4);
  slF0.nameLen = 4;
  slF0.typeId = TY_PTR_U8;
  slF0.nominalTypeId = TY_PTR_U8;
  slF0.offset = 0;
  slF0.size = 4;
  let slF1Ptr = s0Alloc(sizeof(FieldInfo));
  let slF1 = changetype<FieldInfo>(slF1Ptr);
  slF1.namePtr = s0ChkLitStr(108, 101, 110, 0, 0, 0, 0, 0, 0, 0, 3);
  slF1.nameLen = 3;
  slF1.typeId = TY_I32;
  slF1.nominalTypeId = TY_I32;
  slF1.offset = 4;
  slF1.size = 4;
  changetype<FieldInfo>(slF0Ptr).next = slF1Ptr;
  sliceSt.firstField = slF0Ptr;
  sliceSt.next = ctx.firstStruct;
  ctx.firstStruct = sliceStPtr;
  if (ctx.structBuckets != 0) {
    let slbIdx: i32 = fnvHash256(sliceName, 5);
    let slSlot: usize = ctx.structBuckets + ((slbIdx * 8) as usize);
    sliceSt.hashNext = load<usize>(slSlot);
    store<usize>(slSlot, sliceStPtr);
  }
  let cur = prog.firstChild;
  while (cur != 0) {
    let decl = changetype<AstNode>(cur);
    if (decl.kind == NK_NEWTYPE) {
      let ntPtr = s0Alloc(sizeof(NewtypeInfo));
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
      let stPtr = s0Alloc(sizeof(StructInfo));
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
          let align = (1 if isPacked != 0 else fSize);
          if (isPacked == 0 && (fSize == 8 || align == 8)) maxFieldAlign = 8;
          if (align > 1) {
            offset = (offset + align - 1) & ~(align - 1);
          }
          let fInfoPtr = s0Alloc(sizeof(FieldInfo));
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
      let structAlign: i32 = (1 if isPacked != 0 else maxFieldAlign);
      if (minAlign > structAlign) structAlign = minAlign;
      st.size = (offset if structAlign <= 1 else ((offset + structAlign - 1) & ~(structAlign - 1)));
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
      let gPtr = s0Alloc(sizeof(GlobalInfo));
      let g = changetype<GlobalInfo>(gPtr);
      g.namePtr = decl.namePtr;
      g.nameLen = decl.nameLen;
      g.typeId = (resolveTypeNode(ctx, decl.typeNode) if decl.typeNode != 0 else TY_I32);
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
  ctx.nextFnIdx = fnIdx;

  // Pass 1.5: Check global initializers before function bodies so forward references see inferred global types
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
        let gTy = (changetype<GlobalInfo>(gInfoPtr).typeId if gInfoPtr != 0 else decl.resolvedType);
        if (!isCompatibleType(ctx, gTy, gInitTy) && !(isNullLiteral(decl.right) && isNullableType(ctx, gTy))) {
          checkErrorCode(changetype<AstNode>(decl.right), CERR_TYPE_MISMATCH, gTy, gInitTy);
        } else {
          let uGTy = unwrapNewtype(ctx, gTy);
          let rNode = changetype<AstNode>(decl.right);
          if ((uGTy == TY_I64 || uGTy == TY_U64) && rNode.kind == NK_INT) {
            rNode.resolvedType = unwrapPhysicalType(ctx, uGTy);
          }
        }
      }
    }
    cur = decl.next;
  }

  // Pass 2: Check function bodies & symbolic blocks
  let defFnIdx: i32 = 0;
  cur = prog.firstChild;
  while (cur != 0) {
    let decl = changetype<AstNode>(cur);
    if (decl.kind == NK_RECORD_LIT || decl.kind == NK_ARRAY_LIT) {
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
          addLocal(ctx, f.namePtr, f.nameLen, (f.nominalTypeId if f.nominalTypeId != 0 else f.typeId), -1);
          fPtr = f.next;
        }
        ctx.scopeDepth = 1;
        ctx.inSymBlock = 1;
        let child = decl.firstChild;
        while (child != 0) {
          let ch = changetype<AstNode>(child);
          if (ch.kind == NK_SYM_BLOCK) {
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
      ctx.firstLambda = 0;
      ctx.localCount = 0;
      ctx.localTypesCap = 256;
      ctx.localTypesPtr = s0Alloc(1024);
      ctx.scopeDepth = 0;
      ctx.loopDepth = 0;
      ctx.curRetType = (changetype<FnInfo>(fnInfoPtr).retType if fnInfoPtr != 0 else decl.resolvedType);
      ctx.inferRet = (1 if decl.extra == 0 else 0);
      ctx.inferredRetType = TY_VOID;
      ctx.isSsa = (1 if (decl.op & 8) != 0 else 0);
      ctx.inNoGc = (1 if (decl.op & 16) != 0 else 0);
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
      checkStmt(ctx, decl.right);
      if (ctx.inferRet != 0) {
        decl.resolvedType = unwrapPhysicalType(ctx, ctx.inferredRetType);
        if (fnInfoPtr != 0) changetype<FnInfo>(fnInfoPtr).retType = ctx.inferredRetType;
      }
      let finalRetTy: i32 = (ctx.inferredRetType if ctx.inferRet != 0 else ctx.curRetType);
      if (finalRetTy != TY_VOID && decl.right != 0 && ctx.labelCount == 0 && decl.extLen == 0 && (decl.op & 32) == 0) {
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
  if (gErrCount > 0) host_exit(1);
  prog.extra = ctxPtr;
  return ctxPtr;
}

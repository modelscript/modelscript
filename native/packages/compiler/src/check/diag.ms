// SPDX-License-Identifier: AGPL-3.0-or-later
// Type-checker diagnostic formatting and error counters, routed through DiagnosticRegistry.
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { exit } from "@modelscript/std/sys";
import { AstNode } from "../ir/ast";
import {
  arrayElemType,
  arrayLen,
  isArrayType,
  isFnType,
  fnTypeParamAt,
  fnTypeParamCount,
  fnTypeRetType,
  isNewtypeId,
  isNullableType,
  isStructId,
  isTypedPtr,
  isUnitType,
  ptrElemType,
  TY_BOOL,
  TY_ERROR,
  TY_F32,
  TY_F64,
  TY_I16,
  TY_I32,
  TY_I64,
  TY_I8,
  TY_NEVER,
  TY_NULL,
  TY_STR,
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
  unitBaseType,
  unitDim,
  unwrapNullable,
} from "../ir/types";
import { dimI, dimK, dimL, dimM, dimT } from "../ir/units";
import { diagErrorAtFileIdSpanSeverity, diagErrorCount } from "../diag";

export enum CheckError {
  Unknown = 0,
  UnknownType = 1,
  UndefinedIdent = 2,
  UndefinedFn = 3,
  ArgTypeMismatch = 4,
  ArityMismatch = 5,
  TypeMismatch = 6,
  ReturnMismatch = 7,
  InvalidOp = 8,
  InvalidAssign = 9,
  NotAStruct = 10,
  UnknownField = 11,
  SsaReassign = 12,
  SsaDom = 13,
  VoidReturn = 14,
  MissingReturn = 15,
  UnknownLabel = 16,
  BranchArity = 17,
  RequiresFailed = 18,
  OntologyError = 19,
  DiError = 20,
  PrivateAccess = 21,
  NullableAccess = 22,
  InvalidOverride = 23,
  StaticAssertFailed = 24,
  StaticAssertNotConst = 25,
  RefinementViolated = 26,
  AlreadyConsumed = 27,
  DimOverflow = 28,
  InvalidAlign = 29,
}

export enum DiagnosticLocale {
  En = 0,
  Ar = 1,
}

function bufDimFactor(b: ByteBuffer, namePtr: usize, nameLen: i32, exp: i32, first: bool): bool {
  if (!first) b.writeByte(42); // '*'
  b.writeBytes(namePtr as u8*, nameLen);
  if (exp != 1) {
    b.writeByte(94); // '^'
    b.writeDecimalI32(exp);
  }
  return false;
}

function bufUnitDim(b: ByteBuffer, d: i32): void {
  let l = dimL(d);
  let m = dimM(d);
  let t = dimT(d);
  let i = dimI(d);
  let k = dimK(d);
  let hasPos = l > 0 || m > 0 || t > 0 || i > 0 || k > 0;
  let hasNeg = l < 0 || m < 0 || t < 0 || i < 0 || k < 0;
  if (hasPos) {
    let first = true;
    if (m > 0) first = bufDimFactor(b, "kg" as usize, 2, m, first);
    if (l > 0) first = bufDimFactor(b, "m" as usize, 1, l, first);
    if (t > 0) first = bufDimFactor(b, "s" as usize, 1, t, first);
    if (i > 0) first = bufDimFactor(b, "A" as usize, 1, i, first);
    if (k > 0) first = bufDimFactor(b, "K" as usize, 1, k, first);
  } else {
    b.writeByte(49); // '1'
  }
  if (hasNeg) {
    b.writeByte(47); // '/'
    let first = true;
    if (m < 0) first = bufDimFactor(b, "kg" as usize, 2, -m, first);
    if (l < 0) first = bufDimFactor(b, "m" as usize, 1, -l, first);
    if (t < 0) first = bufDimFactor(b, "s" as usize, 1, -t, first);
    if (i < 0) first = bufDimFactor(b, "A" as usize, 1, -i, first);
    if (k < 0) first = bufDimFactor(b, "K" as usize, 1, -k, first);
  }
}

function bufTypeName(b: ByteBuffer, ty: i32): void {
  switch (ty) {
    case TY_I8: { b.writeString("i8" as u8*); return; }
    case TY_I16: { b.writeString("i16" as u8*); return; }
    case TY_I32: { b.writeString("i32" as u8*); return; }
    case TY_I64: { b.writeString("i64" as u8*); return; }
    case TY_F32: { b.writeString("f32" as u8*); return; }
    case TY_F64: { b.writeString("f64" as u8*); return; }
    case TY_U8: { b.writeString("u8" as u8*); return; }
    case TY_U16: { b.writeString("u16" as u8*); return; }
    case TY_U32: { b.writeString("u32" as u8*); return; }
    case TY_U64: { b.writeString("u64" as u8*); return; }
    case TY_BOOL: { b.writeString("bool" as u8*); return; }
    case TY_VOID: { b.writeString("void" as u8*); return; }
    case TY_NEVER: { b.writeString("never" as u8*); return; }
    case TY_USIZE: { b.writeString("usize" as u8*); return; }
    case TY_V128: { b.writeString("v128" as u8*); return; }
    case TY_F32X4: { b.writeString("f32x4" as u8*); return; }
    case TY_F64X2: { b.writeString("f64x2" as u8*); return; }
    case TY_I32X4: { b.writeString("i32x4" as u8*); return; }
    case TY_STR: { b.writeString("str" as u8*); return; }
    case TY_NULL: { b.writeString("null" as u8*); return; }
    case TY_ERROR: { b.writeString("<error>" as u8*); return; }
    default: break;
  }
  if (isUnitType(ty)) {
    if (unitBaseType(ty) == TY_F32) b.writeString("f32<" as u8*);
    else b.writeString("f64<" as u8*);
    bufUnitDim(b, unitDim(ty));
    b.writeByte(62); // '>'
    return;
  }
  if (isNullableType(ty)) { bufTypeName(b, unwrapNullable(ty)); b.writeByte(63); return; } // '?'
  if (isFnType(ty)) {
    b.writeByte(40); // '('
    let pc = fnTypeParamCount(ty);
    let pi = 0;
    while (pi < pc) {
      if (pi > 0) b.writeString(", " as u8*);
      bufTypeName(b, fnTypeParamAt(ty, pi));
      pi += 1;
    }
    b.writeString(") => " as u8*);
    bufTypeName(b, fnTypeRetType(ty));
    return;
  }
  if (isArrayType(ty)) {
    bufTypeName(b, arrayElemType(ty));
    b.writeByte(91); // '['
    b.writeDecimalI32(arrayLen(ty));
    b.writeByte(93); // ']'
    return;
  }
  if (isNewtypeId(ty)) { b.writeString("newtype" as u8*); return; }
  if (isTypedPtr(ty)) { bufTypeName(b, ptrElemType(ty)); b.writeByte(42); return; } // '*'
  if (isStructId(ty)) { b.writeString("struct" as u8*); return; }
  b.writeString("unknown" as u8*);
}

function bufQuotedName(b: ByteBuffer, node: AstNode): void {
  if (node.namePtr != 0 && node.nameLen > 0) {
    b.writeString(" '" as u8*);
    b.writeBytes(node.namePtr as u8*, node.nameLen);
    b.writeByte(39); // '\''
  }
}

function emitArabicError(b: ByteBuffer, node: AstNode, errCode: i32, expectedTy: i32, actualTy: i32): bool {
  switch (errCode) {
    case CheckError.UnknownType: {
      b.writeBytes("نوع غير معروف" as u8*, 24);
      bufQuotedName(b, node);
      return true;
    }
    case CheckError.UndefinedIdent: {
      b.writeBytes("معرف غير معرف" as u8*, 24);
      bufQuotedName(b, node);
      return true;
    }
    case CheckError.UndefinedFn: {
      b.writeBytes("دالة غير معرفة" as u8*, 26);
      bufQuotedName(b, node);
      return true;
    }
    case CheckError.TypeMismatch:
    case CheckError.ReturnMismatch:
    case CheckError.ArgTypeMismatch: {
      b.writeBytes("عدم تطابق النوع: " as u8*, 30);
      bufTypeName(b, expectedTy);
      b.writeString(", " as u8*);
      bufTypeName(b, actualTy);
      return true;
    }
    case CheckError.InvalidAssign: {
      b.writeBytes("هدف إسناد غير صالح" as u8*, 33);
      return true;
    }
    case CheckError.MissingReturn: {
      b.writeBytes("قيمة إرجاع مفقودة: " as u8*, 34);
      bufTypeName(b, expectedTy);
      return true;
    }
    case CheckError.NullableAccess: {
      b.writeBytes("لا يمكن الوصول إلى عضو على نوع فارغ" as u8*, 63);
      bufQuotedName(b, node);
      return true;
    }
    case CheckError.InvalidOverride: {
      b.writeBytes("الدالة المعلّمة بـ 'override' لا تتجاوز أي دالة مطابقة في الفئة الأساسية" as u8*, 123);
      bufQuotedName(b, node);
      return true;
    }
    default: return false;
  }
}

function emitEnglishError(b: ByteBuffer, node: AstNode, errCode: i32, expectedTy: i32, actualTy: i32): void {
  switch (errCode) {
    case CheckError.UnknownType: {
      b.writeString("Unknown type" as u8*);
      bufQuotedName(b, node);
      return;
    }
    case CheckError.UndefinedIdent: {
      b.writeString("Undefined identifier" as u8*);
      bufQuotedName(b, node);
      return;
    }
    case CheckError.UndefinedFn: {
      b.writeString("Undefined function" as u8*);
      bufQuotedName(b, node);
      return;
    }
    case CheckError.ArgTypeMismatch: {
      b.writeString("Argument type mismatch: expected " as u8*);
      bufTypeName(b, expectedTy);
      b.writeString(", got " as u8*);
      bufTypeName(b, actualTy);
      return;
    }
    case CheckError.ArityMismatch: {
      b.writeString("Wrong argument count for" as u8*);
      bufQuotedName(b, node);
      return;
    }
    case CheckError.TypeMismatch: {
      b.writeString("Type mismatch: expected " as u8*);
      bufTypeName(b, expectedTy);
      b.writeString(", got " as u8*);
      bufTypeName(b, actualTy);
      return;
    }
    case CheckError.ReturnMismatch: {
      b.writeString("Return type mismatch: expected " as u8*);
      bufTypeName(b, expectedTy);
      b.writeString(", got " as u8*);
      bufTypeName(b, actualTy);
      return;
    }
    case CheckError.VoidReturn: {
      b.writeString("Void function cannot return value" as u8*);
      return;
    }
    case CheckError.MissingReturn: {
      b.writeString("Missing return value of " as u8*);
      bufTypeName(b, expectedTy);
      return;
    }
    case CheckError.InvalidOp: {
      b.writeString("Invalid operator for " as u8*);
      bufTypeName(b, actualTy);
      return;
    }
    case CheckError.InvalidAssign: {
      b.writeString("Invalid assignment target" as u8*);
      return;
    }
    case CheckError.NotAStruct: {
      b.writeString("Member access on non-struct type" as u8*);
      return;
    }
    case CheckError.UnknownField: {
      b.writeString("Unknown field" as u8*);
      bufQuotedName(b, node);
      return;
    }
    case CheckError.SsaReassign: {
      b.writeString("Cannot reassign SSA var" as u8*);
      bufQuotedName(b, node);
      return;
    }
    case CheckError.SsaDom: {
      b.writeString("SSA var" as u8*);
      bufQuotedName(b, node);
      b.writeString(" not dominated" as u8*);
      return;
    }
    case CheckError.UnknownLabel: {
      b.writeString("Unknown branch target" as u8*);
      bufQuotedName(b, node);
      return;
    }
    case CheckError.BranchArity: {
      b.writeString("Branch argument count mismatch" as u8*);
      bufQuotedName(b, node);
      return;
    }
    case CheckError.RequiresFailed: {
      b.writeString("Requires constraint violated" as u8*);
      bufQuotedName(b, node);
      return;
    }
    case CheckError.OntologyError: {
      b.writeString("Ontology consistency error" as u8*);
      bufQuotedName(b, node);
      return;
    }
    case CheckError.DiError: {
      b.writeString("DI wiring error" as u8*);
      bufQuotedName(b, node);
      return;
    }
    case CheckError.PrivateAccess: {
      b.writeString("Cannot access private/protected member" as u8*);
      bufQuotedName(b, node);
      return;
    }
    case CheckError.NullableAccess: {
      b.writeString("Cannot access member on nullable type" as u8*);
      bufQuotedName(b, node);
      return;
    }
    case CheckError.InvalidOverride: {
      b.writeString("Method marked 'override' does not override any matching method in a base class" as u8*);
      bufQuotedName(b, node);
      return;
    }
    case CheckError.StaticAssertFailed: {
      b.writeString("static_assert failed" as u8*);
      if (node.namePtr != 0 && node.nameLen > 0) {
        b.writeString(": " as u8*);
        b.writeBytes(node.namePtr as u8*, node.nameLen);
      }
      return;
    }
    case CheckError.StaticAssertNotConst: {
      b.writeString("static_assert condition must be a compile-time constant" as u8*);
      return;
    }
    case CheckError.RefinementViolated: {
      b.writeString("Refinement predicate violated for" as u8*);
      bufQuotedName(b, node);
      return;
    }
    case CheckError.AlreadyConsumed: {
      b.writeString("Use of consumed value" as u8*);
      bufQuotedName(b, node);
      return;
    }
    case CheckError.DimOverflow: {
      b.writeString("Unit dimension exponent overflow" as u8*);
      return;
    }
    case CheckError.InvalidAlign: {
      b.writeString("Alignment must be a power of two" as u8*);
      return;
    }
    default: {
      b.writeString("Semantic error" as u8*);
      bufQuotedName(b, node);
      return;
    }
  }
}

class CheckerDiagnostics {
  public accumulateErrors: bool;
  public locale: i32;
  public exitOnError: bool;

  constructor() {
    this.accumulateErrors = false;
    this.locale = DiagnosticLocale.En;
    this.exitOnError = true;
  }

  public reportErrorCode(node: AstNode, errCode: i32, expectedTy: i32, actualTy: i32): void {
    let ln = node.line if node.line > 0 else 1;
    let cl = node.col if node.col > 0 else 1;
    let b = new ByteBuffer(128);
    let severity = "error: " as u8*;
    let handledAr = false;

    if (this.locale == DiagnosticLocale.Ar) {
      severity = "خطأ: " as u8*;
      handledAr = emitArabicError(b, node, errCode, expectedTy, actualTy);
    }

    if (!handledAr) {
      emitEnglishError(b, node, errCode, expectedTy, actualTy);
    }

    diagErrorAtFileIdSpanSeverity(node.fileId, ln, cl, node.endLine, node.endCol, severity, b.toView());
    if (!this.accumulateErrors && this.exitOnError) exit(1);
  }

  public exitOnErrors(): void {
    if (diagErrorCount() > 0 && this.exitOnError) exit(1);
  }
}

let gCheckerDiag: CheckerDiagnostics? = null;

function checkerDiag(): CheckerDiagnostics {
  let d = gCheckerDiag;
  if (d != null) return d;
  let created = new CheckerDiagnostics();
  gCheckerDiag = created;
  return created;
}

export function setAccumulateErrors(v: i32): void {
  let d = checkerDiag();
  d.accumulateErrors = v != 0;
}

export function checkErrorCount(): i32 {
  return diagErrorCount();
}

export function setCheckDiagLocale(loc: i32): void {
  let d = checkerDiag();
  d.locale = loc;
}

export function checkErrorCode(node: AstNode, errCode: i32, expectedTy: i32, actualTy: i32): void {
  let d = checkerDiag();
  d.reportErrorCode(node, errCode, expectedTy, actualTy);
}

export function exitOnCheckErrors(): void {
  let d = checkerDiag();
  d.exitOnErrors();
}

export function checkError(node: AstNode): void {
  checkErrorCode(node, CheckError.Unknown, 0, 0);
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Type-checker diagnostic formatting and error counters, routed through DiagnosticRegistry.
import { alloc } from "@modelscript/std/mem/arena";
import { printError } from "@modelscript/std/sys/bootstrap/io";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { exit } from "@modelscript/std/sys/bootstrap/sys";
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
  TY_NEWTYPE_BASE,
  TY_STRUCT_BASE,
  TY_VOID,
  NewtypeInfo,
  StructInfo,
  unitBaseType,
  unitDim,
  unwrapNullable,
} from "../ir/types";
import { CheckContext } from "../ir/symbols";
import { dimI, dimJ, dimK, dimL, dimM, dimN, dimT } from "../ir/units";
import {
  DIAG_FORMAT_TEXT,
  diagAttachHelp,
  diagErrorCount,
  diagErrorWithMeta,
  diagFlushStructured,
  diagGetFormat,
  diagNoteAtFileIdSpan,
} from "../diag";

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

export const MAX_ACCUMULATED_ERRORS: i32 = 50;

export const PARSE_ERR_UNKNOWN: i32 = 0;
export const PARSE_ERR_UNEXPECTED_TOKEN: i32 = 1;
export const PARSE_ERR_UNEXPECTED_EOF: i32 = 2;
export const PARSE_ERR_MISSING_CLOSER: i32 = 3;
export const PARSE_ERR_MISSING_SEMI: i32 = 4;
export const PARSE_ERR_INVALID_LITERAL: i32 = 5;
export const PARSE_ERR_EXPECTED_IDENT: i32 = 6;
export const PARSE_ERR_EXPECTED_TYPE: i32 = 7;
export const PARSE_ERR_EXPECTED_EXPR: i32 = 8;
export const PARSE_ERR_INVALID_DECL: i32 = 9;
export const PARSE_ERR_LIMIT: i32 = 10;

export function parseErrorCodeString(parseCode: i32): String {
  switch (parseCode) {
    case 1: return "MSP0001";
    case 2: return "MSP0002";
    case 3: return "MSP0003";
    case 4: return "MSP0004";
    case 5: return "MSP0005";
    case 6: return "MSP0006";
    case 7: return "MSP0007";
    case 8: return "MSP0008";
    case 9: return "MSP0009";
    case 10: return "MSP0010";
    default: return "MSP0000";
  }
}

export function checkErrorCodeString(errCode: i32): String {
  switch (errCode) {
    case CheckError.UnknownType: return "MSE0001";
    case CheckError.UndefinedIdent: return "MSE0002";
    case CheckError.UndefinedFn: return "MSE0003";
    case CheckError.ArgTypeMismatch: return "MSE0004";
    case CheckError.ArityMismatch: return "MSE0005";
    case CheckError.TypeMismatch: return "MSE0006";
    case CheckError.ReturnMismatch: return "MSE0007";
    case CheckError.InvalidOp: return "MSE0008";
    case CheckError.InvalidAssign: return "MSE0009";
    case CheckError.NotAStruct: return "MSE0010";
    case CheckError.UnknownField: return "MSE0011";
    case CheckError.SsaReassign: return "MSE0012";
    case CheckError.SsaDom: return "MSE0013";
    case CheckError.VoidReturn: return "MSE0014";
    case CheckError.MissingReturn: return "MSE0015";
    case CheckError.UnknownLabel: return "MSE0016";
    case CheckError.BranchArity: return "MSE0017";
    case CheckError.RequiresFailed: return "MSE0018";
    case CheckError.OntologyError: return "MSE0019";
    case CheckError.DiError: return "MSE0020";
    case CheckError.PrivateAccess: return "MSE0021";
    case CheckError.NullableAccess: return "MSE0022";
    case CheckError.InvalidOverride: return "MSE0023";
    case CheckError.StaticAssertFailed: return "MSE0024";
    case CheckError.StaticAssertNotConst: return "MSE0025";
    case CheckError.RefinementViolated: return "MSE0026";
    case CheckError.AlreadyConsumed: return "MSE0027";
    case CheckError.DimOverflow: return "MSE0028";
    case CheckError.InvalidAlign: return "MSE0029";
    default: return "MSE0000";
  }
}

export enum DiagnosticLocale {
  En = 0,
  Ar = 1,
}

function bufDimFactor(b: ByteBuffer, namePtr: usize, nameLen: i32, exp: i32, first: bool): bool {
  if (!first) b.writeByte(42); // '*'
  unsafe { b.writeBytes(namePtr as u8*, nameLen); }
  if (exp != 1) {
    b.writeView(`^${exp}`);
  }
  return false;
}

function bufUnitDim(b: ByteBuffer, d: i32): void {
  let l = dimL(d);
  let m = dimM(d);
  let t = dimT(d);
  let i = dimI(d);
  let k = dimK(d);
  let n = dimN(d);
  let j = dimJ(d);
  let hasPos = l > 0 || m > 0 || t > 0 || i > 0 || k > 0 || n > 0 || j > 0;
  let hasNeg = l < 0 || m < 0 || t < 0 || i < 0 || k < 0 || n < 0 || j < 0;
  if (hasPos) {
    let first = true;
    if (m > 0) first = bufDimFactor(b, "kg" as usize, 2, m, first);
    if (l > 0) first = bufDimFactor(b, "m" as usize, 1, l, first);
    if (t > 0) first = bufDimFactor(b, "s" as usize, 1, t, first);
    if (i > 0) first = bufDimFactor(b, "A" as usize, 1, i, first);
    if (k > 0) first = bufDimFactor(b, "K" as usize, 1, k, first);
    if (n > 0) first = bufDimFactor(b, "mol" as usize, 3, n, first);
    if (j > 0) first = bufDimFactor(b, "cd" as usize, 2, j, first);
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
    if (n < 0) first = bufDimFactor(b, "mol" as usize, 3, -n, first);
    if (j < 0) first = bufDimFactor(b, "cd" as usize, 2, -j, first);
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
    for (pi in 0..pc) {
      if (pi > 0) b.writeString(", " as u8*);
      bufTypeName(b, fnTypeParamAt(ty, pi));
    }
    b.writeString(") => " as u8*);
    bufTypeName(b, fnTypeRetType(ty));
    return;
  }
  if (isArrayType(ty)) {
    bufTypeName(b, arrayElemType(ty));
    b.writeView(`[${arrayLen(ty)}]`);
    return;
  }
  if (isNewtypeId(ty)) {
    let ctx = checkerDiag().activeCtx;
    if (ctx != null) {
      let ntPtr = ctx.findNewtypeById(ty - TY_NEWTYPE_BASE);
      if (ntPtr != 0) {
        unsafe { let nt = ntPtr as NewtypeInfo;
        if (nt.namePtr != 0 && nt.nameLen > 0) {
          b.writeBytes(nt.namePtr as u8*, nt.nameLen as isize);
          return;
        } }
      }
    }
    b.writeString("newtype" as u8*);
    return;
  }
  if (isTypedPtr(ty)) { bufTypeName(b, ptrElemType(ty)); b.writeByte(42); return; } // '*'
  if (isStructId(ty)) {
    let ctx = checkerDiag().activeCtx;
    if (ctx != null) {
      let stPtr = ctx.findStructById(ty - TY_STRUCT_BASE);
      if (stPtr != 0) {
        unsafe { let st = stPtr as StructInfo;
        if (st.namePtr != 0 && st.nameLen > 0) {
          b.writeBytes(st.namePtr as u8*, st.nameLen as isize);
          return;
        } }
      }
    }
    b.writeString("struct" as u8*);
    return;
  }
  b.writeString("unknown" as u8*);
}

function bufQuotedName(b: ByteBuffer, node: AstNode): void {
  if (node.namePtr != 0 && node.nameLen > 0) {
    b.writeView(` '${node.nameView()}'`);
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
      if (expectedTy != 0 || actualTy != 0) {
        b.writeString(": expected " as u8*);
        b.writeDecimalI32(expectedTy);
        b.writeString(", got " as u8*);
        b.writeDecimalI32(actualTy);
      }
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
        b.writeView(`: ${node.nameView()}`);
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
  public failFast: bool;
  public errorCapHit: bool;
  public locale: i32;
  public exitOnError: bool;
  public activeCtx: CheckContext?;

  constructor() {
    this.accumulateErrors = true;
    this.failFast = false;
    this.errorCapHit = false;
    this.locale = DiagnosticLocale.En;
    this.exitOnError = true;
    this.activeCtx = null;
  }

  public reportErrorCode(node: AstNode, errCode: i32, expectedTy: i32, actualTy: i32): void {
    let ln = node.line if node.line > 0 else 1;
    let cl = node.col if node.col > 0 else 1;
    if (diagErrorCount() < MAX_ACCUMULATED_ERRORS) {
      this.errorCapHit = false;
    }
    if (this.accumulateErrors && diagErrorCount() >= MAX_ACCUMULATED_ERRORS) {
      if (!this.errorCapHit) {
        this.errorCapHit = true;
        diagNoteAtFileIdSpan(node.fileId, ln, cl, 0, 0, "error limit reached (50); suppressing further errors");
      }
      return;
    }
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

    diagErrorWithMeta(
      node.fileId,
      ln,
      cl,
      node.getEndLine(),
      node.getEndCol(),
      severity,
      b.toView(),
      checkErrorCodeString(errCode),
      String.new(0, 0)
    );
    if (!this.accumulateErrors && this.exitOnError) {
      if (diagGetFormat() != DIAG_FORMAT_TEXT) diagFlushStructured();
      exit(1);
    }
  }

  public exitOnErrors(): void {
    if (diagErrorCount() > 0 && this.exitOnError) {
      if (diagGetFormat() != DIAG_FORMAT_TEXT) diagFlushStructured();
      exit(1);
    }
  }
}

let gCheckerDiag: CheckerDiagnostics? = null;

function checkerDiag(): CheckerDiagnostics {
  let d = gCheckerDiag ?? new CheckerDiagnostics();
  gCheckerDiag = d;
  return d;
}

export function setCheckDiagContext(ctx: CheckContext?): void {
  checkerDiag().activeCtx = ctx;
}

export function setAccumulateErrors(v: i32): void {
  let d = checkerDiag();
  if (v != 0) {
    d.accumulateErrors = !d.failFast;
  } else {
    d.accumulateErrors = false;
  }
}

export function getAccumulateErrors(): bool {
  return checkerDiag().accumulateErrors;
}

export function setFailFast(v: bool): void {
  let d = checkerDiag();
  d.failFast = v;
  d.accumulateErrors = !v;
  if (!v) d.errorCapHit = false;
}

export function getFailFast(): bool {
  return checkerDiag().failFast;
}

export function reportParseErrorCode(
  fileId: i32,
  line: i32,
  col: i32,
  endLine: i32,
  endCol: i32,
  parseCode: i32,
  msg: String,
  help: String
): void {
  let ln = line if line > 0 else 1;
  let cl = col if col > 0 else 1;
  diagErrorWithMeta(fileId, ln, cl, endLine, endCol, "error: " as u8*, msg, parseErrorCodeString(parseCode), help);
}

export function setCheckerExitOnError(v: bool): void {
  let d = checkerDiag();
  d.exitOnError = v;
}

export function getCheckerExitOnError(): bool {
  return checkerDiag().exitOnError;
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

const LEV_MAX_LEN: i32 = 64;
const LEV_MAX_DIST: i32 = 2;

let gLevPrev: i32* = 0 as i32*;
let gLevCurr: i32* = 0 as i32*;

// Bounded Levenshtein distance between `a` and `b`.
// Returns exact distance in [0..2], or 3 (> 2) when strings differ by more than 2 edits
// or exceed the 64-byte identifier bound.
export function editDistance(a: String, b: String): i32 {
  let la = a.len as i32;
  let lb = b.len as i32;
  if (la < 0 || lb < 0) return LEV_MAX_DIST + 1;
  let diff = la - lb;
  if (diff < 0) diff = -diff;
  if (diff > LEV_MAX_DIST) return LEV_MAX_DIST + 1;
  if (la == 0) return lb;
  if (lb == 0) return la;
  if (!a.isValid() || !b.isValid()) return LEV_MAX_DIST + 1;
  if (la > LEV_MAX_LEN || lb > LEV_MAX_LEN) return LEV_MAX_DIST + 1;

  if ((gLevPrev as usize) == 0) {
    unsafe { gLevPrev = alloc(((LEV_MAX_LEN + 1) * 4) as usize) as i32*;
    gLevCurr = alloc(((LEV_MAX_LEN + 1) * 4) as usize) as i32*; }
  }
  let prev = gLevPrev;
  let curr = gLevCurr;
  for (let j = 0; j <= lb; j += 1) {
    unsafe { prev[j] = j; }
  }
  let aData = a.data;
  let bData = b.data;
  for (let i = 1; i <= la; i += 1) {
    unsafe { curr[0] = i; }
    let rowMin = i;
    unsafe { let ca = aData[i - 1];
    for (let j = 1; j <= lb; j += 1) {
      let cost = 0 if ca == bData[j - 1] else 1;
      let m = prev[j] + 1;
      let ins = curr[j - 1] + 1;
      if (ins < m) m = ins;
      let sub = prev[j - 1] + cost;
      if (sub < m) m = sub;
      curr[j] = m;
      if (m < rowMin) rowMin = m;
    } }
    if (rowMin > LEV_MAX_DIST) return LEV_MAX_DIST + 1;
    let tmp = prev;
    prev = curr;
    curr = tmp;
  }
  unsafe { let res = prev[lb];
  if (res > LEV_MAX_DIST) return LEV_MAX_DIST + 1;
  return res; }
}

// Returns the closest candidate name within bounded Levenshtein distance
// (<= 1 for 1-2 byte names, <= 2 otherwise; excludes exact matches of distance 0).
// Returns an empty String if no candidate is close enough.
export function suggestClosestName(
  target: String,
  candPtrs: usize*,
  candLens: i32*,
  candCount: i32
): String {
  if (!target.isValid() || target.len <= 0 || candCount <= 0) return String.new(0, 0);
  let maxDist: i32 = 2;
  if (target.len <= 2) maxDist = 1;
  let bestDist: i32 = maxDist + 1;
  let bestPtr: usize = 0;
  let bestLen: i32 = 0;
  for (let i: i32 = 0; i < candCount; i += 1) {
    unsafe {
      let cPtr = candPtrs[i];
      let cLen = candLens[i];
      if (cPtr == 0 || cLen <= 0) continue;
      let d = editDistance(target, String.new(cPtr, cLen as isize));
      if (d > 0 && d < bestDist) {
        bestDist = d;
        bestPtr = cPtr;
        bestLen = cLen;
        if (bestDist == 1) {
          // Keep scanning only if we want first-seen distance-1 tie-break (already satisfied).
          break;
        }
      }
    }
  }
  if (bestPtr == 0 || bestLen <= 0) return String.new(0, 0);
  return String.new(bestPtr, bestLen as isize);
}

export function diagHintDidYouMean(candidate: String): void {
  if (!candidate.isValid() || candidate.len <= 0) return;
  if (diagGetFormat() != DIAG_FORMAT_TEXT) {
    let help = `did you mean '${candidate}'?`;
    diagAttachHelp(help);
    return;
  }
  let out = `  help: did you mean '${candidate}'?\n`;
  printError(out.data as usize, out.len);
}

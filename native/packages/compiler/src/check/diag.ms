// SPDX-License-Identifier: AGPL-3.0-or-later
// Type-checker diagnostic formatting and error counters.
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { printError } from "@modelscript/std/io";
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
  isOwnType,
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
  TY_VOID,
  unitBaseType,
  unitDim,
  unwrapNullable,
  unwrapOwnType,
} from "../ir/types";
import { dimI, dimK, dimL, dimM, dimT } from "../ir/units";
import { diagCountError, diagErrorCount, diagPrintFilePrefix } from "../diag";

function eprintI32(v: i32): void {
  let b = new ByteBuffer(16);
  b.writeDecimalI32(v);
  printError(b.data as usize, b.len as i32);
}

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
  UseAfterMove = 27,
  DimOverflow = 28,
  InvalidAlign = 29,
}

export enum DiagnosticLocale {
  En = 0,
  Ar = 1,
}

function eprintDimFactor(namePtr: usize, nameLen: i32, exp: i32, first: bool): bool {
  if (!first) printError("*" as usize, 1);
  printError(namePtr, nameLen);
  if (exp != 1) {
    printError("^" as usize, 1);
    eprintI32(exp);
  }
  return false;
}

function eprintUnitDim(d: i32): void {
  let l = dimL(d);
  let m = dimM(d);
  let t = dimT(d);
  let i = dimI(d);
  let k = dimK(d);
  let hasPos = l > 0 || m > 0 || t > 0 || i > 0 || k > 0;
  let hasNeg = l < 0 || m < 0 || t < 0 || i < 0 || k < 0;
  if (hasPos) {
    let first = true;
    if (m > 0) first = eprintDimFactor("kg" as usize, 2, m, first);
    if (l > 0) first = eprintDimFactor("m" as usize, 1, l, first);
    if (t > 0) first = eprintDimFactor("s" as usize, 1, t, first);
    if (i > 0) first = eprintDimFactor("A" as usize, 1, i, first);
    if (k > 0) first = eprintDimFactor("K" as usize, 1, k, first);
  } else {
    printError("1" as usize, 1);
  }
  if (hasNeg) {
    printError("/" as usize, 1);
    let first = true;
    if (m < 0) first = eprintDimFactor("kg" as usize, 2, -m, first);
    if (l < 0) first = eprintDimFactor("m" as usize, 1, -l, first);
    if (t < 0) first = eprintDimFactor("s" as usize, 1, -t, first);
    if (i < 0) first = eprintDimFactor("A" as usize, 1, -i, first);
    if (k < 0) first = eprintDimFactor("K" as usize, 1, -k, first);
  }
}

function eprintTypeName(ty: i32): void {
  if (ty == TY_I8) { printError("i8" as usize, 2); return; } // i8
  if (ty == TY_I16) { printError("i16" as usize, 3); return; } // i16
  if (ty == TY_I32) { printError("i32" as usize, 3); return; } // i32
  if (ty == TY_I64) { printError("i64" as usize, 3); return; } // i64
  if (ty == TY_F32) { printError("f32" as usize, 3); return; } // f32
  if (ty == TY_F64) { printError("f64" as usize, 3); return; } // f64
  if (ty == TY_U8) { printError("u8" as usize, 2); return; } // u8
  if (ty == TY_U16) { printError("u16" as usize, 3); return; } // u16
  if (ty == TY_U32) { printError("u32" as usize, 3); return; } // u32
  if (ty == TY_U64) { printError("u64" as usize, 3); return; } // u64
  if (ty == TY_BOOL) { printError("bool" as usize, 4); return; } // bool
  if (ty == TY_VOID) { printError("void" as usize, 4); return; } // void
  if (ty == TY_NEVER) { printError("never" as usize, 5); return; } // never
  if (ty == TY_USIZE) { printError("usize" as usize, 5); return; } // usize
  if (ty == TY_STR) { printError("str" as usize, 3); return; } // str
  if (ty == TY_NULL) { printError("null" as usize, 4); return; } // null
  if (ty == TY_ERROR) { printError("<error>" as usize, 7); return; } // <error>
  if (isUnitType(ty)) {
    if (unitBaseType(ty) == TY_F32) printError("f32<" as usize, 4);
    else printError("f64<" as usize, 4);
    eprintUnitDim(unitDim(ty));
    printError(">" as usize, 1);
    return;
  }
  if (isOwnType(ty)) { printError("own " as usize, 4); eprintTypeName(unwrapOwnType(ty)); return; }
  if (isNullableType(ty)) { eprintTypeName(unwrapNullable(ty)); printError("?" as usize, 1); return; }
  if (isFnType(ty)) {
    printError("(" as usize, 1);
    let pc = fnTypeParamCount(ty);
    let pi = 0;
    while (pi < pc) {
      if (pi > 0) printError(", " as usize, 2);
      eprintTypeName(fnTypeParamAt(ty, pi));
      pi += 1;
    }
    printError(") => " as usize, 5);
    eprintTypeName(fnTypeRetType(ty));
    return;
  }
  if (isArrayType(ty)) {
    eprintTypeName(arrayElemType(ty));
    printError("[" as usize, 1);
    eprintI32(arrayLen(ty));
    printError("]" as usize, 1);
    return;
  }
  if (isNewtypeId(ty)) { printError("newtype" as usize, 7); return; } // newtype
  if (isTypedPtr(ty)) { eprintTypeName(ptrElemType(ty)); printError("*" as usize, 1); return; }
  if (isStructId(ty)) { printError("struct" as usize, 6); return; } // struct
  printError("unknown" as usize, 7);
}

function eprintQuotedName(node: AstNode): void {
  if (node.namePtr != 0 && node.nameLen > 0) {
    printError(" '" as usize, 2);
    printError(node.namePtr, node.nameLen);
    printError("'" as usize, 1);
  }
}

class CheckerDiagnostics {
  public accumulateErrors: i32;
  public locale: i32;
  public exitOnError: i32;

  constructor() {
    this.accumulateErrors = 0;
    this.locale = DiagnosticLocale.En;
    this.exitOnError = 1;
  }

  public reportErrorCode(node: AstNode, errCode: i32, expectedTy: i32, actualTy: i32): void {
    diagCountError();
    let ln = node.line if node.line > 0 else 1;
    let cl = node.col if node.col > 0 else 1;
    diagPrintFilePrefix(node.fileId);
    eprintI32(ln);
    printError(":" as usize, 1);
    eprintI32(cl);
    if (node.endLine > 0 && node.endCol > 0) {
      printError("-" as usize, 1);
      eprintI32(node.endLine);
      printError(":" as usize, 1);
      eprintI32(node.endCol);
    }
    if (this.locale == DiagnosticLocale.Ar) {
      // ": خطأ: "
      printError(": خطأ: " as usize, 10);
      if (errCode == CheckError.UnknownType) {
        // "نوع غير معروف"
        printError("نوع غير معروف" as usize, 24);
        eprintQuotedName(node);
        printError("\n" as usize, 1);
        return;
      } else if (errCode == CheckError.UndefinedIdent) {
        // "معرف غير معرف"
        printError("معرف غير معرف" as usize, 24);
        eprintQuotedName(node);
        printError("\n" as usize, 1);
        return;
      } else if (errCode == CheckError.UndefinedFn) {
        // "دالة غير معرفة"
        printError("دالة غير معرفة" as usize, 26);
        eprintQuotedName(node);
        printError("\n" as usize, 1);
        return;
      } else if (errCode == CheckError.TypeMismatch || errCode == CheckError.ReturnMismatch || errCode == CheckError.ArgTypeMismatch) {
        // "عدم تطابق النوع: "
        printError("عدم تطابق النوع: " as usize, 30);
        eprintTypeName(expectedTy);
        printError(", " as usize, 2);
        eprintTypeName(actualTy);
        printError("\n" as usize, 1);
        return;
      } else if (errCode == CheckError.InvalidAssign) {
        // "هدف إسناد غير صالح"
        printError("هدف إسناد غير صالح\n" as usize, 34);
        return;
      } else if (errCode == CheckError.MissingReturn) {
        // "قيمة إرجاع مفقودة: "
        printError("قيمة إرجاع مفقودة: " as usize, 34);
        eprintTypeName(expectedTy);
        printError("\n" as usize, 1);
        return;
      } else if (errCode == CheckError.NullableAccess) {
        // "لا يمكن الوصول إلى عضو على نوع فارغ"
        printError("لا يمكن الوصول إلى عضو على نوع فارغ" as usize, 63);
        eprintQuotedName(node);
        printError("\n" as usize, 1);
        return;
      } else if (errCode == CheckError.InvalidOverride) {
        // "الدالة المعلّمة بـ 'override' لا تتجاوز أي دالة مطابقة في الفئة الأساسية"
        printError("الدالة المعلّمة بـ 'override' لا تتجاوز أي دالة مطابقة في الفئة الأساسية" as usize, 123);
        eprintQuotedName(node);
        printError("\n" as usize, 1);
        return;
      }
    }
    printError(": error: " as usize, 9);

    if (errCode == CheckError.UnknownType) {
      printError("Unknown type" as usize, 12);
      eprintQuotedName(node);
    } else if (errCode == CheckError.UndefinedIdent) {
      printError("Undefined identifier" as usize, 20);
      eprintQuotedName(node);
    } else if (errCode == CheckError.UndefinedFn) {
      printError("Undefined function" as usize, 18);
      eprintQuotedName(node);
    } else if (errCode == CheckError.ArgTypeMismatch) {
      printError("Argument type mismatch: expected " as usize, 33);eprintTypeName(expectedTy);
      printError(", got " as usize, 6);
      eprintTypeName(actualTy);
    } else if (errCode == CheckError.ArityMismatch) {
      printError("Wrong argument count for" as usize, 24);
      eprintQuotedName(node);
    } else if (errCode == CheckError.TypeMismatch) {
      printError("Type mismatch: expected " as usize, 24);eprintTypeName(expectedTy);
      printError(", got " as usize, 6);
      eprintTypeName(actualTy);
    } else if (errCode == CheckError.ReturnMismatch) {
      printError("Return type mismatch: expected " as usize, 31);eprintTypeName(expectedTy);
      printError(", got " as usize, 6);
      eprintTypeName(actualTy);
    } else if (errCode == CheckError.VoidReturn) {
      printError("Void function cannot return value" as usize, 33);
    } else if (errCode == CheckError.MissingReturn) {
      printError("Missing return value of " as usize, 24);
      eprintTypeName(expectedTy);
    } else if (errCode == CheckError.InvalidOp) {
      printError("Invalid operator for " as usize, 21);
      eprintTypeName(actualTy);
    } else if (errCode == CheckError.InvalidAssign) {
      printError("Invalid assignment target" as usize, 25);
    } else if (errCode == CheckError.NotAStruct) {
      printError("Member access on non-struct type" as usize, 32);
    } else if (errCode == CheckError.UnknownField) {
      printError("Unknown field" as usize, 13);
      eprintQuotedName(node);
    } else if (errCode == CheckError.SsaReassign) {
      printError("Cannot reassign SSA var" as usize, 23);
      eprintQuotedName(node);
    } else if (errCode == CheckError.SsaDom) {
      printError("SSA var" as usize, 7);
      eprintQuotedName(node);
      printError(" not dominated" as usize, 14);
    } else if (errCode == CheckError.UnknownLabel) {
      printError("Unknown branch target" as usize, 21);
      eprintQuotedName(node);
    } else if (errCode == CheckError.BranchArity) {
      printError("Branch argument count mismatch" as usize, 30);
      eprintQuotedName(node);
    } else if (errCode == CheckError.RequiresFailed) {
      printError("Requires constraint violated" as usize, 28);
      eprintQuotedName(node);
    } else if (errCode == CheckError.OntologyError) {
      printError("Ontology consistency error" as usize, 26);
      eprintQuotedName(node);
    } else if (errCode == CheckError.DiError) {
      printError("DI wiring error" as usize, 15);
      eprintQuotedName(node);
    } else if (errCode == CheckError.PrivateAccess) {
      printError("Cannot access private/protected member" as usize, 38);
      eprintQuotedName(node);
    } else if (errCode == CheckError.NullableAccess) {
      printError("Cannot access member on nullable type" as usize, 37);
      eprintQuotedName(node);
    } else if (errCode == CheckError.InvalidOverride) {
      printError("Method marked 'override' does not override any matching method in a base class" as usize, 78);
      eprintQuotedName(node);
    } else if (errCode == CheckError.StaticAssertFailed) {
      printError("static_assert failed" as usize, 20);
      if (node.namePtr != 0 && node.nameLen > 0) {
        printError(": " as usize, 2);
        printError(node.namePtr, node.nameLen);
      }
    } else if (errCode == CheckError.StaticAssertNotConst) {
      printError("static_assert condition must be a compile-time constant" as usize, 55);
    } else if (errCode == CheckError.RefinementViolated) {
      printError("Refinement predicate violated for" as usize, 33);
      eprintQuotedName(node);
    } else if (errCode == CheckError.UseAfterMove) {
      printError("Use of moved value" as usize, 18);
      eprintQuotedName(node);
    } else if (errCode == CheckError.DimOverflow) {
      printError("Unit dimension exponent overflow" as usize, 32);
    } else if (errCode == CheckError.InvalidAlign) {
      printError("Alignment must be a power of two" as usize, 32);
    } else {
      printError("Semantic error" as usize, 14);
      eprintQuotedName(node);
    }
    printError("\n" as usize, 1);
    if (this.accumulateErrors == 0 && this.exitOnError != 0) exit(1);
  }

  public exitOnErrors(): void {
    if (diagErrorCount() > 0 && this.exitOnError != 0) exit(1);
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
  d.accumulateErrors = v;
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


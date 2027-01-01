// SPDX-License-Identifier: AGPL-3.0-or-later
// Expression type checking and builtin call validation.
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { alloc, scratchAlloc, scratchAllocPool, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { AstNode, DECL_FLAG_DECLARE, DECL_FLAG_UNSAFE, NodeKind, appendChild, newNode } from "../ir/ast";
import { cloneAstTree, copyAstNodeScalars } from "../ir/clone";
import { DIM_OVERFLOW, dimAdd, dimSub, parseUnitDim, parseUnitOffset, parseUnitScale } from "../ir/units";
import {
  TK_AMP,
  TK_ANDAND,
  TK_BANG,
  TK_CARET,
  TK_EQ,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_MINUSEQ,
  TK_NEQ,
  TK_OROR,
  TK_PERCENT,
  TK_PIPE,
  TK_PLUS,
  TK_PLUSEQ,
  TK_SHL,
  TK_SHR,
  TK_SLASH,
  TK_STAR,
  TK_TILDE,
} from "../parse/tokens";
import {
  arrayElemType,
  arrayLen,
  famElemType,
  FieldInfo,
  FunctionInfo,
  GlobalInfo,
  internArrayType,
  isArrayType,
  isFamType,
  isFnType,
  isHalfFloatType,
  isInt128Type,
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
  makeUnitType,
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
  TY_NEWTYPE_BASE,
  TY_NULL,
  TY_PTR_U8,
  TY_STR,
  TY_STRUCT_BASE,
  TY_U16,
  TY_U32,
  TY_U64,
  TY_U128,
  TY_U8,
  TY_USIZE,
  TY_VOID,
  unitDim,
  unwrapNullable,
  Visibility,
  BUILTIN_CALL_INDIRECT,
  BUILTIN_CLI,
  BUILTIN_FN_ADDR,
  BUILTIN_HLT,
  BUILTIN_INB,
  BUILTIN_INL,
  BUILTIN_INVLPG,
  BUILTIN_INW,
  BUILTIN_LOAD,
  BUILTIN_MEM_COPY,
  BUILTIN_MEM_FILL,
  BUILTIN_MEM_GROW,
  BUILTIN_MEM_ZEROIZE,
  BUILTIN_OUTB,
  BUILTIN_OUTL,
  BUILTIN_OUTW,
  BUILTIN_STATIC_ASSERT,
  BUILTIN_STI,
  BUILTIN_STORE,
  BUILTIN_SYMBOLIC,
  BUILTIN_VA_ARG,
  BUILTIN_SETJMP,
  BUILTIN_LONGJMP,
  BUILTIN_VOLATILE_LOAD,
  BUILTIN_VOLATILE_STORE,
} from "../ir/types";
import { targetPtrSize } from "../emit/config";
import {
  CheckContext,
  typeByteSize,
} from "../ir/symbols";
import { CheckError, checkError, checkErrorCode, diagHintDidYouMean, editDistance } from "./diag";
import {
  borrowCheckViewUse,
  borrowClearView,
  borrowIsAffineType,
  borrowOnOwnerMutate,
  checkCallBorrowAliasing,
  isMutatingContainerMethod,
} from "./borrow";
import { diagErrorAtFileId, diagFilePathForId, diagNoteAtFileIdSpan, diagWarnAtFileId } from "../diag";
import {
  detectConsoleLogHabit,
  detectMissingStdImport,
  detectNullableHabit,
  detectUnsafeHabit,
  emitHabitHelp,
} from "./habit-detectors";

let gInUnsafeDepth: i32 = 0;
let gAddrOfIndexNode: AstNode? = null;

export function enterUnsafeScope(): void {
  gInUnsafeDepth += 1;
}

export function exitUnsafeScope(): void {
  if (gInUnsafeDepth > 0) gInUnsafeDepth -= 1;
}

export function isInUnsafeScope(): bool {
  return gInUnsafeDepth > 0;
}

function strContainsLit(hay: String, needle: u8*, needleLen: i32): bool {
  if (!hay.isValid() || hay.len < needleLen || needleLen <= 0) return false;
  let limit = (hay.len as i32) - needleLen;
  let hPtr = hay.data as usize;
  let i = 0;
  while (i <= limit) {
    if (bytesSliceEqual(hPtr + (i as usize), needleLen, needle as usize, needleLen)) {
      return true;
    }
    i += 1;
  }
  return false;
}

let gUnsafeExemptCache: u8* = 0 as u8*;
let gUnsafeExemptCacheCap: i32 = 0;

export function resetUnsafeExemptCache(): void {
  if ((gUnsafeExemptCache as usize) != 0 && gUnsafeExemptCacheCap > 0) {
    unsafe {
      for (let i = 0; i < gUnsafeExemptCacheCap; i += 1) gUnsafeExemptCache[i] = 0u8;
    }
  }
}

export function isUnsafeExemptFile(fileId: i32): bool {
  if (fileId <= 0) return true;
  if (fileId < gUnsafeExemptCacheCap && (gUnsafeExemptCache as usize) != 0) {
    unsafe {
      let cached = gUnsafeExemptCache[fileId];
      if (cached != 0u8) return cached == 2u8;
    }
  }
  let p = diagFilePathForId(fileId);
  let res = false;
  if (!p.isValid() || p.len <= 0) {
    res = true;
  } else if (strContainsLit(p, "tools/bootstrap/" as u8*, 16) || strContainsLit(p, "gen/stage0-grammar.ms" as u8*, 21)) {
    res = true;
  }
  if (fileId < 16384) {
    if (fileId >= gUnsafeExemptCacheCap) {
      let newCap = gUnsafeExemptCacheCap if gUnsafeExemptCacheCap > 0 else 512;
      while (newCap <= fileId) newCap = newCap * 2;
      unsafe {
        let nb = alloc(newCap as usize) as u8*;
        for (let i = 0; i < gUnsafeExemptCacheCap; i += 1) nb[i] = gUnsafeExemptCache[i];
        for (let j = gUnsafeExemptCacheCap; j < newCap; j += 1) nb[j] = 0u8;
        gUnsafeExemptCache = nb;
      }
      gUnsafeExemptCacheCap = newCap;
    }
    unsafe { gUnsafeExemptCache[fileId] = 2u8 if res else 1u8; }
  }
  return res;
}

function hasExternalAnnotation(fnNode: AstNode): bool {
  let ann = fnNode.typeNode;
  while (ann != null) {
    if (
      ann.kind == NodeKind.Annotation &&
      (bytesSliceEqual(ann.namePtr, ann.nameLen, "external" as usize, 8) ||
        bytesSliceEqual(ann.namePtr, ann.nameLen, "extern" as usize, 6))
    ) {
      return true;
    }
    ann = ann.next;
  }
  return false;
}

function unsafeCallLabel(callNode: AstNode): String {
  let cal = callNode.left;
  if (cal != null && (cal.kind == NodeKind.Ident || cal.kind == NodeKind.Member) && cal.nameLen > 0) {
    return cal.nameView();
  }
  return String.new(0, 0);
}

function checkUnsafeFnCall(node: AstNode, fnInfo: FunctionInfo): void {
  let fnNode = fnInfo.nodePtr;
  if (fnNode == null) return;
  if (isInUnsafeScope() || isUnsafeExemptFile(node.fileId)) return;
  if ((fnNode.op & DECL_FLAG_UNSAFE) != 0) {
    diagErrorAtFileId(
      node.fileId,
      node.line,
      node.col,
      String.fromCString("call to 'unsafe' function requires an 'unsafe' block or 'unsafe function'" as usize)
    );
    emitHabitHelp(detectUnsafeHabit(unsafeCallLabel(node), node.col, node.getEndCol()));
    return;
  }
  if ((fnNode.op & DECL_FLAG_DECLARE) != 0 && hasExternalAnnotation(fnNode)) {
    if (!isUnsafeExemptFile(fnNode.fileId)) {
      diagErrorAtFileId(
        node.fileId,
        node.line,
        node.col,
        String.fromCString("call to '@external' FFI function requires an 'unsafe' block or 'unsafe function'" as usize)
      );
      emitHabitHelp(detectUnsafeHabit(unsafeCallLabel(node), node.col, node.getEndCol()));
    }
  }
}

function isUnsafeBuiltinId(bid: i32): bool {
  return (
    bid == BUILTIN_LOAD ||
    bid == BUILTIN_STORE ||
    bid == BUILTIN_VOLATILE_LOAD ||
    bid == BUILTIN_VOLATILE_STORE ||
    bid == BUILTIN_MEM_COPY ||
    bid == BUILTIN_MEM_FILL ||
    bid == BUILTIN_MEM_ZEROIZE ||
    bid == BUILTIN_INB ||
    bid == BUILTIN_OUTB ||
    bid == BUILTIN_INW ||
    bid == BUILTIN_OUTW ||
    bid == BUILTIN_INL ||
    bid == BUILTIN_OUTL ||
    bid == BUILTIN_CLI ||
    bid == BUILTIN_STI ||
    bid == BUILTIN_HLT ||
    bid == BUILTIN_INVLPG ||
    bid == BUILTIN_SETJMP ||
    bid == BUILTIN_LONGJMP
  );
}

function checkUnsafeBuiltinCall(node: AstNode, bid: i32): void {
  if (!isUnsafeBuiltinId(bid)) return;
  if (!isInUnsafeScope() && !isUnsafeExemptFile(node.fileId)) {
    diagErrorAtFileId(
      node.fileId,
      node.line,
      node.col,
      String.fromCString("call to low-level memory/MMIO intrinsic requires an 'unsafe' block or 'unsafe function'" as usize)
    );
    emitHabitHelp(detectUnsafeHabit(node.nameView(), node.col, node.getEndCol()));
  }
}

import {} from "./builtins";

function parseVariantFieldTagCheck(namePtr: usize, nameLen: i32): i32 {
  if (nameLen < 5) return -1;
  unsafe { let b = namePtr as u8*;
  if (b[0] != ('_' as u8) || b[1] != ('v' as u8)) return -1;
  let i = 2;
  let tag = 0;
  let tagDigits = 0;
  while (i < nameLen) {
    let c = b[i] as i32;
    if (c >= ('0' as i32) && c <= ('9' as i32)) {
      tag = tag * 10 + (c - ('0' as i32));
      tagDigits += 1;
      i += 1;
    } else {
      break;
    }
  }
  if (tagDigits == 0 || i >= nameLen || b[i] != ('_' as u8)) return -1;
  i += 1;
  let idxDigits = 0;
  while (i < nameLen) {
    let c = b[i] as i32;
    if (c >= ('0' as i32) && c <= ('9' as i32)) {
      idxDigits += 1;
      i += 1;
    } else {
      return -1;
    }
  }
  if (idxDigits == 0) return -1;
  return tag; }
}

function isTaggedEnumStructInfo(st: StructInfo): bool {
  let fPtr = st.firstField;
  if (fPtr == 0) return false;
  unsafe { let f0 = fPtr as FieldInfo;
  if (!bytesSliceEqual(f0.namePtr, f0.nameLen, "tag" as usize, 3)) return false;
  if (f0.typeId != TY_I32) return false;
  let hasVariant = false;
  let cur = f0.next;
  while (cur != 0) {
    let f = cur as FieldInfo;
    if (parseVariantFieldTagCheck(f.namePtr, f.nameLen) < 0) return false;
    hasVariant = true;
    cur = f.next;
  }
  return hasVariant; }
}

function isVboxCallOnIdent(rNode: AstNode?, idNode: AstNode): bool {
  if (rNode == null || rNode.kind != NodeKind.Call) return false;
  let cal = rNode.left;
  if (cal == null || cal.kind != NodeKind.Ident) return false;
  if (cal.nameLen <= 6 || !bytesSliceEqual(cal.namePtr + ((cal.nameLen - 6) as usize), 6, "__vbox" as usize, 6)) {
    return false;
  }
  let arg = rNode.firstChild;
  if (arg == null || arg.next != null || arg.kind != NodeKind.Ident) return false;
  return bytesSliceEqual(arg.namePtr, arg.nameLen, idNode.namePtr, idNode.nameLen);
}

function isNullLitExpr(n: AstNode): bool {
  if (n.kind == NodeKind.Null) return true;
  if (n.kind == NodeKind.Int && n.intVal == 0 && ((n.intVal64 as i32) != 0 || n.intVal64 == (0 as i64))) return true;
  return false;
}

function isNarrowablePath(n: AstNode?): bool {
  if (n == null) return false;
  if (n.kind == NodeKind.Ident) return true;
  if (n.kind == NodeKind.Member) return isNarrowablePath(n.left);
  return false;
}

function appendNarrowPath(buf: ByteBuffer, n: AstNode): void {
  if (n.kind == NodeKind.Ident) {
    unsafe { buf.writeBytes(n.namePtr as u8*, n.nameLen as isize); }
    return;
  }
  let l = n.left;
  if (n.kind == NodeKind.Member && l != null) {
    appendNarrowPath(buf, l);
    buf.writeByte(46); // '.'
    unsafe { buf.writeBytes(n.namePtr as u8*, n.nameLen as isize); }
  }
}

let gNarrowPathBuf: ByteBuffer? = null;

export function formatNarrowPath(n: AstNode): String {
  let existing = gNarrowPathBuf;
  if (existing != null) {
    existing.clear();
    appendNarrowPath(existing, n);
    return existing.toView();
  }
  let buf = new ByteBuffer(64);
  gNarrowPathBuf = buf;
  appendNarrowPath(buf, n);
  return buf.toView();
}

export function extractNullCheck(cond: AstNode?, outIsNotNull: i32*): AstNode? {
  if (cond == null) return null;
  if (cond.kind == NodeKind.Unary && cond.op == TK_BANG) {
    let cl = cond.left;
    if (cl != null) {
      let inner = extractNullCheck(cl, outIsNotNull);
      if (inner != null) {
        unsafe { outIsNotNull[0] = 0 if outIsNotNull[0] != 0 else 1; }
        return inner;
      }
      return null;
    }
  }
  if (cond.kind == NodeKind.Binary && (cond.op == TK_EQEQ || cond.op == TK_NEQ)) {
    let l = cond.left;
    let r = cond.right;
    if (l != null && r != null) {
      if (isNarrowablePath(l) && isNullLitExpr(r)) {
        unsafe { outIsNotNull[0] = 1 if cond.op == TK_NEQ else 0; }
        return l;
      }
      if (isNarrowablePath(r) && isNullLitExpr(l)) {
        unsafe { outIsNotNull[0] = 1 if cond.op == TK_NEQ else 0; }
        return r;
      }
    }
  }
  return null;
}

export function extractTypeNarrow(cond: AstNode?, outIsPositive: i32*): AstNode? {
  if (cond == null) return null;
  if (cond.kind == NodeKind.Unary && cond.op == TK_BANG) {
    let cl = cond.left;
    if (cl != null) {
      let inner = extractTypeNarrow(cl, outIsPositive);
      if (inner != null) {
        unsafe { outIsPositive[0] = 0 if outIsPositive[0] != 0 else 1; }
        return inner;
      }
      return null;
    }
  }
  if (cond.kind == NodeKind.Block && cond.op == 2 && cond.nameLen > 0 && cond.typeNode != null) {
    unsafe { outIsPositive[0] = 1; }
    return cond;
  }
  if (cond.kind == NodeKind.Is) {
    let l = cond.left;
    if (l != null && l.kind == NodeKind.Ident && cond.typeNode != null) {
      cond.namePtr = l.namePtr;
      cond.nameLen = l.nameLen;
      unsafe { outIsPositive[0] = 1; }
      return cond;
    }
  }
  return null;
}

function hasMethodReceiverParam(fnDecl: AstNode?): bool {
  if (fnDecl == null) return false;
  let p = fnDecl.firstChild;
  if (p == null) return false;
  return (p.nameLen == 4 && bytesSliceEqual(p.namePtr, 4, "this" as usize, 4)) ||
    (p.nameLen == 4 && bytesSliceEqual(p.namePtr, 4, "self" as usize, 4));
}

function makeRefTempName(id: i32): String {
  let buf = alloc(24);
  unsafe { let b = buf as u8*;
  b[0] = '_' as u8;
  b[1] = '_' as u8;
  b[2] = 'r' as u8;
  b[3] = 'e' as u8;
  b[4] = 'f' as u8;
  b[5] = '_' as u8;
  let pos = 6;
  let n = id;
  if (n == 0) {
    b[pos] = '0' as u8;
    pos += 1;
  } else {
    let mark = scratchMark();
    let rev = scratchAlloc(12) as u8*;
    let rc = 0;
    while (n > 0) {
      rev[rc] = ('0' + (n % 10)) as u8;
      rc += 1;
      n = n / 10;
    }
    while (rc > 0) {
      rc -= 1;
      b[pos] = rev[rc];
      pos += 1;
    }
    scratchReset(mark);
  }
  b[pos] = 0 as u8;
  return String.fromBytes(b, pos as isize); }
}

function cloneAstSubstSelf(node: AstNode?, tmpPtr: usize, tmpLen: i32, depth: i32): AstNode? {
  if (node == null || depth > 64) return null;
  let src = node;
  let dst = newNode(src.kind, src.line, src.col);
  copyAstNodeScalars(dst, src);
  if (src.kind == NodeKind.Ident && bytesSliceEqual(src.namePtr, src.nameLen, "self" as usize, 4)) {
    dst.namePtr = tmpPtr;
    dst.nameLen = tmpLen;
    return dst;
  }
  dst.left = cloneAstSubstSelf(src.left, tmpPtr, tmpLen, depth + 1);
  dst.right = cloneAstSubstSelf(src.right, tmpPtr, tmpLen, depth + 1);
  dst.extra = cloneAstSubstSelf(src.extra, tmpPtr, tmpLen, depth + 1);
  dst.typeNode = cloneAstSubstSelf(src.typeNode, tmpPtr, tmpLen, depth + 1);
  let ch = src.firstChild;
  while (ch != null) {
    appendChild(dst, cloneAstSubstSelf(ch, tmpPtr, tmpLen, depth + 1));
    ch = ch.next;
  }
  return dst;
}

function cloneResolvedExpr(node: AstNode?, depth: i32): AstNode? {
  if (node == null || depth > 64) return null;
  let src = node;
  let dst = newNode(src.kind, src.line, src.col);
  copyAstNodeScalars(dst, src);
  dst.resolvedType = src.resolvedType;
  dst.resolvedIdx = src.resolvedIdx;
  dst.left = cloneResolvedExpr(src.left, depth + 1);
  dst.right = cloneResolvedExpr(src.right, depth + 1);
  dst.extra = cloneResolvedExpr(src.extra, depth + 1);
  dst.typeNode = cloneResolvedExpr(src.typeNode, depth + 1);
  let ch = src.firstChild;
  while (ch != null) {
    appendChild(dst, cloneResolvedExpr(ch, depth + 1));
    ch = ch.next;
  }
  return dst;
}

function findMethodByParts(ctx: CheckContext, typePtr: usize, typeLen: i32, methPtr: usize, methLen: i32): usize {
  let mark = scratchMark();
  let total = typeLen + 1 + methLen;
  let mPtr = scratchAlloc((total + 1) as usize);
  let mi = 0;
  while (mi < typeLen) {
    unsafe { (mPtr as u8*)[mi] = (typePtr as u8*)[mi]; }
    mi += 1;
  }
  unsafe { (mPtr as u8*)[typeLen] = '_'; }
  mi = 0;
  while (mi < methLen) {
    unsafe { (mPtr as u8*)[typeLen + 1 + mi] = (methPtr as u8*)[mi]; }
    mi += 1;
  }
  unsafe { (mPtr as u8*)[total] = 0; }
  let fnPtr = ctx.findFunction(mPtr, total);
  scratchReset(mark);
  return fnPtr;
}

export function isFloatLiteralExpr(node: AstNode?): bool {
  if (node == null) return false;
  if (node.kind == NodeKind.Float) return true;
  if (node.kind == NodeKind.Unary && (node.op == TK_MINUS || node.op == TK_PLUS) && node.left != null && node.left.kind == NodeKind.Float) {
    return true;
  }
  return false;
}

export function coerceFloatLiteralToType(node: AstNode?, targetTy: i32): void {
  if (node == null) return;
  if (node.kind == NodeKind.Float) {
    node.resolvedType = targetTy;
    return;
  }
  if (node.kind == NodeKind.Unary && (node.op == TK_MINUS || node.op == TK_PLUS) && node.left != null && node.left.kind == NodeKind.Float) {
    node.resolvedType = targetTy;
    node.left.resolvedType = targetTy;
  }
}

export function coerceFloatLiteralToF32(node: AstNode?): void {
  coerceFloatLiteralToType(node, TY_F32);
}

function noteDefinedHere(fnNode: AstNode?): void {
  if (fnNode != null && fnNode.fileId >= 0 && fnNode.line > 0) {
    diagNoteAtFileIdSpan(
      fnNode.fileId,
      fnNode.line,
      fnNode.col,
      fnNode.getEndLine(),
      fnNode.getEndCol(),
      String.fromCString("defined here" as usize)
    );
  }
}

function isInternalDiagName(namePtr: usize, nameLen: i32): bool {
  if (namePtr == 0 || nameLen <= 0) return true;
  unsafe { return (namePtr as u8*)[0] == ('_' as u8); }
}

export extend CheckContext {
  hintSimilarIdent(node: AstNode): void {
    if (node.namePtr == 0 || node.nameLen <= 0) return;
    let target = node.nameView();
    let bestPtr: usize = 0;
    let bestLen: i32 = 0;
    let bestDist: i32 = 3;
    let lPtr = this.firstLocal;
    while (lPtr != 0) {
      unsafe { let l = lPtr as LocalInfo;
      if (!isInternalDiagName(l.namePtr, l.nameLen)) {
        let d = editDistance(target, String.new(l.namePtr, l.nameLen as isize));
        if (d > 0 && d < bestDist) {
          bestDist = d;
          bestPtr = l.namePtr;
          bestLen = l.nameLen;
        }
      }
      lPtr = l.next; }
    }
    let gPtr = this.firstGlobal;
    while (gPtr != 0) {
      unsafe { let g = gPtr as GlobalInfo;
      if (!isInternalDiagName(g.namePtr, g.nameLen)) {
        let d = editDistance(target, String.new(g.namePtr, g.nameLen as isize));
        if (d > 0 && d < bestDist) {
          bestDist = d;
          bestPtr = g.namePtr;
          bestLen = g.nameLen;
        }
      }
      gPtr = g.next; }
    }
    if (bestPtr != 0 && bestLen > 0) {
      diagHintDidYouMean(String.new(bestPtr, bestLen as isize));
    }
  }

  hintSimilarFn(node: AstNode): void {
    if (node.namePtr == 0 || node.nameLen <= 0) return;
    let target = node.nameView();
    let bestPtr: usize = 0;
    let bestLen: i32 = 0;
    let bestDist: i32 = 3;
    let fPtr = this.firstFn;
    while (fPtr != 0) {
      unsafe { let f = fPtr as FunctionInfo;
      if (!isInternalDiagName(f.namePtr, f.nameLen)) {
        let d = editDistance(target, String.new(f.namePtr, f.nameLen as isize));
        if (d > 0 && d < bestDist) {
          bestDist = d;
          bestPtr = f.namePtr;
          bestLen = f.nameLen;
        }
      }
      fPtr = f.next; }
    }
    if (bestPtr != 0 && bestLen > 0) {
      diagHintDidYouMean(String.new(bestPtr, bestLen as isize));
    }
  }

  hintSimilarMethod(node: AstNode, recvTy: i32): void {
    if (node.namePtr == 0 || node.nameLen <= 0) return;
    let ty = ptrElemType(recvTy) if isTypedPtr(recvTy) else recvTy;
    if (!isStructId(ty)) return;
    let target = node.nameView();
    let bestPtr: usize = 0;
    let bestLen: i32 = 0;
    let bestDist: i32 = 3;
    let curStId = ty - TY_STRUCT_BASE;
    let steps = 0;
    while (curStId >= 0 && steps < 32) {
      let stPtr = this.findStructById(curStId);
      if (stPtr == 0) break;
      unsafe { let st = stPtr as StructInfo;
      let prefixLen = st.nameLen + 1;
      let fPtr = this.firstFn;
      while (fPtr != 0) {
        let f = fPtr as FunctionInfo;
        if (
          f.nameLen > prefixLen &&
          (f.namePtr as u8*)[st.nameLen] == ('_' as u8) &&
          bytesSliceEqual(f.namePtr, st.nameLen, st.namePtr, st.nameLen)
        ) {
          let mPtr = f.namePtr + (prefixLen as usize);
          let mLen = f.nameLen - prefixLen;
          if (!isInternalDiagName(mPtr, mLen)) {
            let d = editDistance(target, String.new(mPtr, mLen as isize));
            if (d > 0 && d < bestDist) {
              bestDist = d;
              bestPtr = mPtr;
              bestLen = mLen;
            }
          }
        }
        fPtr = f.next;
      }
      curStId = st.baseStructId; }
      steps += 1;
    }
    if (bestPtr != 0 && bestLen > 0) {
      diagHintDidYouMean(String.new(bestPtr, bestLen as isize));
    }
  }

  hintSimilarField(node: AstNode, stPtr: usize): void {
    if (node.namePtr == 0 || node.nameLen <= 0 || stPtr == 0) return;
    let target = node.nameView();
    let bestPtr: usize = 0;
    let bestLen: i32 = 0;
    let bestDist: i32 = 3;
    let curStPtr = stPtr;
    let steps = 0;
    while (curStPtr != 0 && steps < 32) {
      unsafe { let st = curStPtr as StructInfo;
      let fPtr = st.firstField;
      while (fPtr != 0) {
        let f = fPtr as FieldInfo;
        if (!isInternalDiagName(f.namePtr, f.nameLen)) {
          let d = editDistance(target, String.new(f.namePtr, f.nameLen as isize));
          if (d > 0 && d < bestDist) {
            bestDist = d;
            bestPtr = f.namePtr;
            bestLen = f.nameLen;
          }
        }
        fPtr = f.next;
      }
      if (st.baseStructId < 0) break;
      curStPtr = this.findStructById(st.baseStructId); }
      steps += 1;
    }
    if (bestPtr != 0 && bestLen > 0) {
      diagHintDidYouMean(String.new(bestPtr, bestLen as isize));
    }
  }

  isCompatibleWithExpr(expected: i32, actual: i32, expr: AstNode?): bool {
    let uExpected = this.unwrapNewtype(expected);
    let uActual = this.unwrapNewtype(actual);
    if (this.isCompatibleType(expected, actual)) {
      if (
        this.writeEmitMeta &&
        expr != null &&
        expr.kind == NodeKind.ArrayLit &&
        isArrayType(uExpected) &&
        isArrayType(uActual) &&
        arrayLen(uExpected) == arrayLen(uActual)
      ) {
        let expElem = arrayElemType(uExpected);
        let uExpElem = this.unwrapNewtype(expElem);
        let ch = expr.firstChild;
        while (ch != null) {
          if ((uExpElem == TY_I64 || uExpElem == TY_U64 || isInt128Type(uExpElem)) && ch.kind == NodeKind.Int) {
            ch.resolvedType = this.unwrapPhysicalType(uExpElem);
          }
          ch = ch.next;
        }
        let expElemSz = this.inlineTypeSize(uExpElem);
        if (expElemSz <= 0) expElemSz = 4;
        expr.resolvedType = this.unwrapPhysicalType(uExpected);
        expr.resolvedIdx = arrayLen(uExpected) * expElemSz;
      }
      return true;
    }
    if (
      expr != null &&
      expr.kind == NodeKind.ArrayLit &&
      isArrayType(uExpected) &&
      isArrayType(uActual) &&
      arrayLen(uExpected) == arrayLen(uActual)
    ) {
      let expElem = arrayElemType(uExpected);
      let uExpElem = this.unwrapNewtype(expElem);
      let cur = expr.firstChild;
      let allOk = true;
      while (cur != null) {
        if (!this.isCompatibleWithExpr(expElem, cur.resolvedType, cur)) {
          allOk = false;
          break;
        }
        cur = cur.next;
      }
      if (allOk) {
        if (this.writeEmitMeta) {
          let ch = expr.firstChild;
          while (ch != null) {
            if ((uExpElem == TY_I64 || uExpElem == TY_U64 || isInt128Type(uExpElem)) && ch.kind == NodeKind.Int) {
              ch.resolvedType = this.unwrapPhysicalType(uExpElem);
            } else if ((uExpElem == TY_F32 || isHalfFloatType(uExpElem)) && isFloatLiteralExpr(ch)) {
              coerceFloatLiteralToType(ch, uExpElem);
            }
            ch = ch.next;
          }
          let expElemSz = this.inlineTypeSize(uExpElem);
          if (expElemSz <= 0) expElemSz = 4;
          expr.resolvedType = this.unwrapPhysicalType(uExpected);
          expr.resolvedIdx = arrayLen(uExpected) * expElemSz;
        }
        return true;
      }
    }
    if (actual == TY_F64 && (uExpected == TY_F32 || isHalfFloatType(uExpected)) && isFloatLiteralExpr(expr)) {
      return true;
    }
    return false;
  }

  evalConstExprWithSelf(node: AstNode?, hasSelf: bool, selfVal: i64): i64 {
    if (node == null) {
      this.constEvalOk = false;
      return 0 as i64;
    }
    let k = node.kind;
    if (k == NodeKind.Ident && hasSelf && bytesSliceEqual(node.namePtr, node.nameLen, "self" as usize, 4)) {
      this.constEvalOk = true;
      return selfVal;
    }
    if (k == NodeKind.Int) {
      this.constEvalOk = true;
      if (node.intVal64 != (0 as i64) || node.intVal == 0) return node.intVal64;
      return node.intVal as i64;
    }
    if (k == NodeKind.Bool || k == NodeKind.Is) {
      this.constEvalOk = true;
      return (1 as i64) if node.intVal != 0 else (0 as i64);
    }
    if (k == NodeKind.Cast) {
      return this.evalConstExprWithSelf(node.left, hasSelf, selfVal);
    }
    if (k == NodeKind.Unary) {
      let lv = this.evalConstExprWithSelf(node.left, hasSelf, selfVal);
      if (!this.constEvalOk) return 0 as i64;
      switch (node.op) {
        case TK_MINUS: return -lv;
        case TK_BANG: return (1 as i64) if lv == (0 as i64) else (0 as i64);
        case TK_TILDE: return ~lv;
        default: {
          this.constEvalOk = false;
          return 0 as i64;
        }
      }
    }
    if (k == NodeKind.Binary) {
      let lv = this.evalConstExprWithSelf(node.left, hasSelf, selfVal);
      if (!this.constEvalOk) return 0 as i64;
      let rv = this.evalConstExprWithSelf(node.right, hasSelf, selfVal);
      if (!this.constEvalOk) return 0 as i64;
      switch (node.op) {
        case TK_PLUS: return lv + rv;
        case TK_MINUS: return lv - rv;
        case TK_STAR: return lv * rv;
        case TK_SLASH: {
          let minI64 = (1 as i64) << (63 as i64);
          if (rv == (0 as i64) || (lv == minI64 && rv == ((0 as i64) - (1 as i64)))) {
            this.constEvalOk = false;
            return 0 as i64;
          }
          return lv / rv;
        }
        case TK_PERCENT: {
          let minI64 = (1 as i64) << (63 as i64);
          if (rv == (0 as i64) || (lv == minI64 && rv == ((0 as i64) - (1 as i64)))) {
            this.constEvalOk = false;
            return 0 as i64;
          }
          return lv % rv;
        }
        case TK_EQEQ: return (1 as i64) if lv == rv else (0 as i64);
        case TK_NEQ: return (1 as i64) if lv != rv else (0 as i64);
        case TK_LT: return (1 as i64) if lv < rv else (0 as i64);
        case TK_LTE: return (1 as i64) if lv <= rv else (0 as i64);
        case TK_GT: return (1 as i64) if lv > rv else (0 as i64);
        case TK_GTE: return (1 as i64) if lv >= rv else (0 as i64);
        case TK_ANDAND: return (1 as i64) if (lv != (0 as i64) && rv != (0 as i64)) else (0 as i64);
        case TK_OROR: return (1 as i64) if (lv != (0 as i64) || rv != (0 as i64)) else (0 as i64);
        case TK_AMP: return lv & rv;
        case TK_PIPE: return lv | rv;
        case TK_CARET: return lv ^ rv;
        case TK_SHL: return lv << rv;
        case TK_SHR: return lv >> rv;
        default: {
          this.constEvalOk = false;
          return 0 as i64;
        }
      }
    }
    if (k == NodeKind.Ternary) {
      let cv = this.evalConstExprWithSelf(node.left, hasSelf, selfVal);
      if (!this.constEvalOk) return 0 as i64;
      if (cv != (0 as i64)) return this.evalConstExprWithSelf(node.right, hasSelf, selfVal);
      return this.evalConstExprWithSelf(node.extra, hasSelf, selfVal);
    }
    this.constEvalOk = false;
    return 0 as i64;
  }

  evalConstExpr(node: AstNode?): i64 {
    return this.evalConstExprWithSelf(node, false, 0 as i64);
  }

  reorderNamedCallArgs(node: AstNode, callee: AstNode, fnInfo: FunctionInfo, savedArgTop: i32, skipRecv: bool): bool {
    let hasNamed = false;
    let scanArg = node.firstChild;
    while (scanArg != null) {
      if (scanArg.kind == NodeKind.Prop) {
        hasNamed = true;
        break;
      }
      scanArg = scanArg.next;
    }
    if (!hasNamed) return true;

    let fnNode = fnInfo.nodePtr;
    if (fnNode == null) {
      checkErrorCode(callee, CheckError.ArityMismatch, 0, 0);
      return false;
    }
    let firstParam = fnNode.firstChild;
    if (skipRecv && firstParam != null) firstParam = firstParam.next;
    let pCount = 0;
    let pScan = firstParam;
    while (pScan != null) {
      if (pScan.kind == NodeKind.Param) pCount += 1;
      pScan = pScan.next;
    }
    if (pCount <= 0) {
      checkErrorCode(callee, CheckError.ArityMismatch, 0, 0);
      return false;
    }

    let scMark = scratchMark();
    unsafe { let paramNodes = scratchAlloc((pCount * 8) as usize) as usize*;
    let slotNodes = scratchAlloc((pCount * 8) as usize) as usize*;
    let slotTypes = scratchAlloc((pCount * 4) as usize) as i32*;
    let slotFilled = scratchAlloc(pCount as usize) as u8*;
    let pi = 0;
    pScan = firstParam;
    while (pScan != null && pi < pCount) {
      if (pScan.kind == NodeKind.Param) {
        paramNodes[pi] = pScan as usize;
        slotNodes[pi] = 0;
        slotTypes[pi] = TY_ERROR;
        slotFilled[pi] = 0;
        pi += 1;
      }
      pScan = pScan.next;
    }

    let seenNamed = false;
    let argTypes = this.argTypesPtr as i32*;
    let arg = node.firstChild;
    let ai = 0;
    while (arg != null) {
      let nextArg = arg.next;
      if (arg.kind == NodeKind.Prop) {
        seenNamed = true;
        let matchIdx = -1;
        let k = 0;
        while (k < pCount) {
          let pn = paramNodes[k] as AstNode;
          if (pn.nameLen == arg.nameLen && bytesSliceEqual(pn.namePtr, pn.nameLen, arg.namePtr, arg.nameLen)) {
            matchIdx = k;
            break;
          }
          k += 1;
        }
        if (matchIdx < 0 || slotFilled[matchIdx] != 0 || arg.right == null) {
          scratchReset(scMark);
          checkErrorCode(arg, CheckError.ArityMismatch, 0, 0);
          noteDefinedHere(fnNode);
          return false;
        }
        slotNodes[matchIdx] = arg.right as usize;
        slotTypes[matchIdx] = argTypes[savedArgTop + ai];
        slotFilled[matchIdx] = 1;
      } else {
        if (seenNamed || ai >= pCount) {
          scratchReset(scMark);
          checkErrorCode(arg, CheckError.ArityMismatch, 0, 0);
          noteDefinedHere(fnNode);
          return false;
        }
        slotNodes[ai] = arg as usize;
        slotTypes[ai] = argTypes[savedArgTop + ai];
        slotFilled[ai] = 1;
      }
      arg = nextArg;
      ai += 1;
    }

    pi = 0;
    while (pi < pCount) {
      if (slotFilled[pi] == 0) {
        let pn = paramNodes[pi] as AstNode;
        if (pn.right == null) {
          scratchReset(scMark);
          checkErrorCode(callee, CheckError.ArityMismatch, 0, 0);
          noteDefinedHere(fnNode);
          return false;
        }
        let defClone = cloneAstTree(pn.right, 0);
        if (defClone == null) {
          scratchReset(scMark);
          checkErrorCode(callee, CheckError.ArityMismatch, 0, 0);
          noteDefinedHere(fnNode);
          return false;
        }
        slotNodes[pi] = defClone as usize;
        slotTypes[pi] = this.checkExpr(defClone);
        slotFilled[pi] = 1;
      }
      pi += 1;
    }

    node.firstChild = null;
    this.argTypesTop = savedArgTop;
    pi = 0;
    while (pi < pCount) {
      let sn = slotNodes[pi] as AstNode;
      sn.next = null;
      appendChild(node, sn);
      this.pushArgType(slotTypes[pi]);
      pi += 1;
    } }
    scratchReset(scMark);
    return true;
  }

  checkCallArgs(node: AstNode, callee: AstNode, fnInfo: FunctionInfo, savedArgTop: i32, skipRecv: bool): void {
    let prevArg: AstNode? = null;
    let argNode = node.firstChild;
    let fnNode = fnInfo.nodePtr;
    let paramNode = fnNode?.firstChild;
    let pi = 0;
    if (skipRecv && paramNode != null) {
      paramNode = paramNode.next;
      pi = 1;
    }
    let ai = 0;
    while (argNode != null && paramNode != null) {
      let nextArg = argNode.next;
      unsafe { let aTy = (this.argTypesPtr as i32*)[savedArgTop + ai];
      let pTy = (fnInfo.paramTypesPtr as i32*)[pi] if fnInfo.paramTypesPtr != 0 && pi < fnInfo.paramCount else paramNode.resolvedType;
      if (aTy != TY_ERROR && pTy != TY_ERROR && !this.isCompatibleWithExpr(pTy, aTy, argNode)) {
        checkErrorCode(argNode, CheckError.ArgTypeMismatch, pTy, aTy);
        prevArg = argNode;
      } else {
        let uPTy = this.unwrapNewtype(pTy);
        if ((uPTy == TY_I64 || uPTy == TY_U64 || isInt128Type(uPTy)) && argNode.kind == NodeKind.Int) {
          argNode.resolvedType = this.unwrapPhysicalType(uPTy);
        } else if ((uPTy == TY_F32 || isHalfFloatType(uPTy)) && isFloatLiteralExpr(argNode)) {
          coerceFloatLiteralToType(argNode, uPTy);
        }
        argNode.next = null;
        let checkedArg = this.checkRefinementValue(pTy, aTy, argNode, true);
        checkedArg.next = nextArg;
        if (prevArg == null) node.firstChild = checkedArg;
        else prevArg.next = checkedArg;
        prevArg = checkedArg;
      } }
      argNode = nextArg;
      paramNode = paramNode.next;
      ai += 1;
      pi += 1;
    }
    while (argNode == null && paramNode != null && paramNode.right != null) {
      let defExpr = cloneAstTree(paramNode.right, 0);
      if (defExpr == null) break;
      let defTy = this.checkExpr(defExpr);
      unsafe { let pTy = (fnInfo.paramTypesPtr as i32*)[pi] if fnInfo.paramTypesPtr != 0 && pi < fnInfo.paramCount else paramNode.resolvedType;
      if (defTy != TY_ERROR && pTy != TY_ERROR && !this.isCompatibleWithExpr(pTy, defTy, defExpr)) {
        checkErrorCode(defExpr, CheckError.ArgTypeMismatch, pTy, defTy);
      } else {
        let uPTy = this.unwrapNewtype(pTy);
        if ((uPTy == TY_I64 || uPTy == TY_U64 || isInt128Type(uPTy)) && defExpr.kind == NodeKind.Int) {
          defExpr.resolvedType = this.unwrapPhysicalType(uPTy);
        } else if ((uPTy == TY_F32 || isHalfFloatType(uPTy)) && isFloatLiteralExpr(defExpr)) {
          coerceFloatLiteralToType(defExpr, uPTy);
        }
        defExpr = this.checkRefinementValue(pTy, defTy, defExpr, true);
      } }
      defExpr.next = null;
      if (prevArg == null) node.firstChild = defExpr;
      else prevArg.next = defExpr;
      prevArg = defExpr;
      paramNode = paramNode.next;
      pi += 1;
    }
    if (argNode != null || paramNode != null) {
      if (fnInfo.isVariadic != 0 && paramNode == null) {
        return;
      }
      let expCount = pi;
      let pRest = paramNode;
      while (pRest != null) {
        expCount += 1;
        pRest = pRest.next;
      }
      let actCount = ai;
      let aRest = argNode;
      while (aRest != null) {
        actCount += 1;
        aRest = aRest.next;
      }
      checkErrorCode(callee, CheckError.ArityMismatch, expCount, actCount);
      noteDefinedHere(fnNode);
    }
  }

  setLocalConsumed(localIdx: i32, consumed: i32): void {
    let cur = this.firstLocal;
    while (cur != 0) {
      unsafe { let l = (cur as LocalInfo);
      if (l.localIdx == localIdx) l.consumed = consumed;
      cur = l.next; }
    }
  }

  markConsumedExpr(expr: AstNode?): void {
    if (expr == null || expr.kind != NodeKind.Ident) return;
    if (expr.nameLen >= 6 && bytesSliceEqual(expr.namePtr, 6, "__raii" as usize, 6)) return;
    let lPtr = this.findLocal(expr.namePtr, expr.nameLen);
    if (lPtr == 0) return;
    unsafe { let l = (lPtr as LocalInfo);
    this.setLocalConsumed(l.localIdx, 1);
    // View/slice provenance safety: closing an owner invalidates any borrowed view derived from it.
    let cur = this.firstLocal;
    while (cur != 0) {
      let vl = cur as LocalInfo;
      if (vl.viewOwnerIdx == l.localIdx) vl.consumed = 1;
      cur = vl.next;
    } }
  }
  isRefinedNewtype(ty: i32): bool {
    if (!isNewtypeId(ty)) return false;
    let ntPtr = this.findNewtypeById(ty - TY_NEWTYPE_BASE);
    if (ntPtr == 0) return false;
    unsafe { return (ntPtr as NewtypeInfo).predicate != null; }
  }

  inlineTypeSize(ty: i32): i32 {
    let u = this.unwrapNewtype(ty);
    let phys = this.unwrapPhysicalType(u);
    if (!isNullableType(u) && isFamType(phys)) {
      return 0;
    }
    if (!isNullableType(u) && isArrayType(phys)) {
      return this.inlineTypeSize(arrayElemType(phys)) * arrayLen(phys);
    }
    if (!isNullableType(u) && isStructId(phys)) {
      let stPtr = this.findStructById(phys - TY_STRUCT_BASE);
      if (stPtr != 0) {
        unsafe { let st = stPtr as StructInfo;
        if (st.isValue != 0 && st.size > 0) return st.size; }
      }
    }
    return typeByteSize(u);
  }

  inlineTypeAlign(ty: i32): i32 {
    let u = this.unwrapNewtype(ty);
    let phys = this.unwrapPhysicalType(u);
    if (!isNullableType(u) && isFamType(phys)) {
      return this.inlineTypeAlign(famElemType(phys));
    }
    if (!isNullableType(u) && isArrayType(phys)) {
      return this.inlineTypeAlign(arrayElemType(phys));
    }
    if (!isNullableType(u) && isStructId(phys)) {
      let stPtr = this.findStructById(phys - TY_STRUCT_BASE);
      if (stPtr != 0) {
        unsafe { let st = stPtr as StructInfo;
        if (st.isValue != 0 && st.align > 0) return st.align; }
      }
    }
    let sz = typeByteSize(u);
    return sz if sz > 0 else 1;
  }

  checkRefinementValue(targetTy: i32, actualTy: i32, valExpr: AstNode, allowRuntimeGuard: bool): AstNode {
    if (valExpr.kind == NodeKind.RecordLit && isNullableType(targetTy)) {
      let uTgt = unwrapNullable(this.unwrapNewtype(targetTy));
      if (isStructId(uTgt)) {
        let stPtr = this.findStructById(uTgt - TY_STRUCT_BASE);
        unsafe { if (stPtr != 0 && (stPtr as StructInfo).isValue != 0) {
          valExpr.op = 2;
        } }
      }
    }
    if (!isNewtypeId(targetTy) || actualTy == targetTy || actualTy == TY_ERROR) return valExpr;
    let ntPtr = this.findNewtypeById(targetTy - TY_NEWTYPE_BASE);
    if (ntPtr == 0) return valExpr;
    unsafe { let nt = ntPtr as NewtypeInfo;
    let pred = nt.predicate;
    if (pred == null) return valExpr;

    this.constEvalOk = false;
    let cv = this.evalConstExpr(valExpr);
    if (this.constEvalOk) {
      this.constEvalOk = false;
      let pv = this.evalConstExprWithSelf(pred, true, cv);
      if (this.constEvalOk) {
        if (pv == (0 as i64)) {
          let diagNode = newNode(valExpr.kind, valExpr.line, valExpr.col);
          diagNode.endSpan = valExpr.endSpan;
          diagNode.fileId = valExpr.fileId;
          diagNode.namePtr = nt.namePtr;
          diagNode.nameLen = nt.nameLen;
          checkErrorCode(diagNode, CheckError.RefinementViolated, 0, 0);
        }
        return valExpr;
      }
    }

    if (allowRuntimeGuard && this.writeEmitMeta) {
      let ln = valExpr.line;
      let cl = valExpr.col;
      let tid = this.refTempCounter;
      this.refTempCounter += 1;
      let tmpName = makeRefTempName(tid);
      let baseTy = this.unwrapNewtype(targetTy);
      let physTy = this.unwrapPhysicalType(baseTy);

      let blk = newNode(NodeKind.Block, ln, cl);
      let tmpLet = newNode(NodeKind.Let, ln, cl);
      tmpLet.namePtr = tmpName.data as usize;
      tmpLet.nameLen = tmpName.len as i32;
      tmpLet.right = valExpr;

      this.scopeDepth += 1;
      let tmpIdx = this.addLocal(tmpLet.namePtr, tmpLet.nameLen, baseTy, this.curBlock);
      tmpLet.resolvedIdx = tmpIdx;
      tmpLet.resolvedType = physTy;

      let substPred = cloneAstSubstSelf(pred, tmpLet.namePtr, tmpLet.nameLen, 0);
      let notNode = newNode(NodeKind.Unary, ln, cl);
      notNode.op = TK_BANG;
      notNode.left = substPred;

      let trapIdent = newNode(NodeKind.Ident, ln, cl);
      trapIdent.namePtr = "__trap" as usize;
      trapIdent.nameLen = 6;
      let trapCall = newNode(NodeKind.Call, ln, cl);
      trapCall.left = trapIdent;
      let trapStmt = newNode(NodeKind.ExprStmt, ln, cl);
      trapStmt.left = trapCall;
      let trapBlk = newNode(NodeKind.Block, ln, cl);
      appendChild(trapBlk, trapStmt);

      let guardIf = newNode(NodeKind.If, ln, cl);
      guardIf.left = notNode;
      guardIf.right = trapBlk;
      this.checkStmt(guardIf);

      let resIdent = newNode(NodeKind.Ident, ln, cl);
      resIdent.namePtr = tmpLet.namePtr;
      resIdent.nameLen = tmpLet.nameLen;
      this.checkExpr(resIdent);

      this.popScopeLocals(this.scopeDepth);
      this.scopeDepth -= 1;

      appendChild(blk, tmpLet);
      appendChild(blk, guardIf);
      appendChild(blk, resIdent);
      blk.resolvedType = physTy;
      return blk;
    } }
    return valExpr;
  }

  checkMemberVisibility(node: AstNode, vis: i32, ownerId: i32): void {
    if (vis == Visibility.Public || ownerId < 0) return;
    if (vis == Visibility.Private) {
      if (this.curOwnerStructId != ownerId) {
        checkErrorCode(node, CheckError.PrivateAccess, 0, 0);
      }
      return;
    }
    if (vis == Visibility.Protected) {
      if (this.curOwnerStructId != ownerId && !this.isSubclassOf(this.curOwnerStructId, ownerId)) {
        checkErrorCode(node, CheckError.PrivateAccess, 0, 0);
      }
    }
  }

  pushTypeNarrowedLocal(namePtr: usize, nameLen: i32, targetTy: i32): void {
    if (!isStructId(targetTy)) return;
    let origPtr = this.findLocal(namePtr, nameLen);
    if (origPtr == 0) return;
    unsafe { let orig = (origPtr as LocalInfo);
    let uOrig = this.unwrapNewtype(unwrapNullable(orig.typeId));
    if (!isStructId(uOrig)) return;
    if (!this.isSubclassOf(targetTy - TY_STRUCT_BASE, uOrig - TY_STRUCT_BASE)) return;
    let lPtr = scratchAllocPool(1, sizeof(LocalInfo)) if this.usePool1 else alloc(sizeof(LocalInfo));
    let l = (lPtr as LocalInfo);
    l.namePtr = orig.namePtr;
    l.nameLen = orig.nameLen;
    l.typeId = targetTy;
    l.localIdx = orig.localIdx;
    l.depth = this.scopeDepth;
    l.defBlock = orig.defBlock;
    l.initialized = orig.initialized;
    l.consumed = orig.consumed;
    l.viewOwnerIdx = orig.viewOwnerIdx;
    l.next = this.firstLocal;
    this.firstLocal = lPtr; }
  }

  pushNarrowedFromCond(cond: AstNode?, targetNotNull: i32): void {
    if (cond == null) return;
    if (targetNotNull != 0 && cond.kind == NodeKind.Binary && cond.op == TK_ANDAND) {
      this.pushNarrowedFromCond(cond.left, 1);
      this.pushNarrowedFromCond(cond.right, 1);
      return;
    }
    if (targetNotNull == 0 && cond.kind == NodeKind.Binary && cond.op == TK_OROR) {
      this.pushNarrowedFromCond(cond.left, 0);
      this.pushNarrowedFromCond(cond.right, 0);
      return;
    }
    if (cond.kind == NodeKind.Unary && cond.op == TK_BANG) {
      let cl = cond.left;
      if (cl != null) {
        this.pushNarrowedFromCond(cl, 0 if targetNotNull != 0 else 1);
        return;
      }
    }
    let m = scratchMark();
    unsafe { let outBox = scratchAlloc(4) as i32*;
    let idNode = extractNullCheck(cond, outBox);
    if (idNode != null && outBox[0] == targetNotNull) {
      scratchReset(m);
      if (idNode.kind == NodeKind.Ident) {
        this.pushNarrowedLocal(idNode.namePtr, idNode.nameLen);
      } else if (idNode.kind == NodeKind.Member) {
        this.pushNarrowedPath(formatNarrowPath(idNode));
      }
      return;
    }
    let narrowNode = extractTypeNarrow(cond, outBox);
    let matched = narrowNode != null && outBox[0] == targetNotNull && narrowNode.typeNode != null;
    scratchReset(m);
    if (matched && narrowNode != null && narrowNode.typeNode != null) {
      let targetTy = this.resolveTypeNode(narrowNode.typeNode);
      this.pushTypeNarrowedLocal(narrowNode.namePtr, narrowNode.nameLen, targetTy);
    } }
  }
  checkExprIdent(node: AstNode): i32 {
    let k = node.kind;
    let lPtr = this.findLocal(node.namePtr, node.nameLen);
    if (lPtr != 0) {
      unsafe { let l = (lPtr as LocalInfo);
      if (this.isSsa && l.defBlock >= 0 && this.domPtr != 0 && this.curBlock >= 0 && this.domWords > 0) {
        let wordIdx = l.defBlock >> 5;
        let bitIdx = l.defBlock & 31;
        let domWord = (this.domPtr as i32*)[this.curBlock * this.domWords + wordIdx];
        if ((domWord & (1 << bitIdx)) == 0) {
          checkErrorCode(node, CheckError.SsaDom, 0, 0);
        }
      }
      if (l.initialized == 0) {
        checkError(node);
      }
      if (l.consumed != 0 && !this.writeEmitMeta) {
        checkErrorCode(node, CheckError.AlreadyConsumed, 0, 0);
      } else if (!this.writeEmitMeta && !isInUnsafeScope() && !isUnsafeExemptFile(node.fileId)) {
        borrowCheckViewUse(node, l.localIdx);
      }
      node.resolvedIdx = l.localIdx;
      node.resolvedType = this.unwrapPhysicalType(l.typeId);
      return l.typeId; }
    }
    let gPtr = this.findGlobal(node.namePtr, node.nameLen);
    if (gPtr != 0) {
      unsafe { let g = (gPtr as GlobalInfo);
      node.resolvedIdx = -(g.globalIdx + 1);
      node.resolvedType = this.unwrapPhysicalType(g.typeId);
      return g.typeId; }
    }
    if (node.nameLen >= 5 && bytesSliceEqual(node.namePtr, 5, "_lam_" as usize, 5)) {
      let fnRefPtr = this.findFunction(node.namePtr, node.nameLen);
      if (fnRefPtr != 0) {
        node.kind = NodeKind.Int;
        unsafe { node.intVal = (fnRefPtr as FunctionInfo).wasmIdx; }
        node.intVal64 = node.intVal as i64;
        node.resolvedType = TY_USIZE;
        return TY_USIZE;
      }
    }
    if (this.inSymBlock) {
      node.resolvedType = TY_F64;
      return TY_F64;
    }
    checkErrorCode(node, CheckError.UndefinedIdent, 0, 0);
    let stdHint = detectMissingStdImport(node.nameView(), node.col);
    if (stdHint != null) {
      emitHabitHelp(stdHint);
    } else {
      this.hintSimilarIdent(node);
    }
    node.resolvedType = TY_ERROR;
    return TY_ERROR;
  }

  checkExprIs(node: AstNode): i32 {
    let k = node.kind;
    let lt = this.unwrapNewtype(this.checkExpr(node.left));
    let rt = this.unwrapNewtype(this.resolveTypeNode(node.typeNode));
    let ul = ptrElemType(lt) if isTypedPtr(lt) else lt;
    let ur = ptrElemType(rt) if isTypedPtr(rt) else rt;
    let ok = ul == ur;
    if (!ok && isStructId(ul) && isStructId(ur) && this.isSubclassOf(ul - TY_STRUCT_BASE, ur - TY_STRUCT_BASE)) {
      ok = true;
    }
    if (!ok && isStructId(ul) && isStructId(ur)) {
      let stP = this.findStructById(ul - TY_STRUCT_BASE);
      if (stP != 0) {
        unsafe { let dn = (stP as StructInfo).nodePtr;
        if (dn != null) {
          let tStP = this.findStructById(ur - TY_STRUCT_BASE);
          if (tStP != 0) {
            let tNamePtr = (tStP as StructInfo).namePtr;
            let tNameLen = (tStP as StructInfo).nameLen;
            let mn = dn.typeNode;
            if (mn != null) {
              if (bytesSliceEqual(mn.namePtr, mn.nameLen, tNamePtr, tNameLen)) ok = true;
            }
            let bn = dn.left;
            if (!ok && bn != null) {
              if (bytesSliceEqual(bn.namePtr, bn.nameLen, tNamePtr, tNameLen)) ok = true;
            }
          }
        } }
      }
    }
    node.intVal = 1 if ok else 0;
    node.resolvedType = TY_BOOL;
    return TY_BOOL;
  }

  findStructMethod(stId: i32, mPtr: usize, mLen: i32): usize {
    let curId = stId;
    let hops = 0;
    let m = scratchMark();
    while (curId >= 0 && hops < 16) {
      let stPtr = this.findStructById(curId);
      if (stPtr == 0) break;
      unsafe { let stInfo = (stPtr as StructInfo);
      let fullLen = stInfo.nameLen + 1 + mLen;
      let buf = scratchAlloc((fullLen + 1) as usize);
      copyBytes(buf, stInfo.namePtr, stInfo.nameLen);
      (buf as u8*)[stInfo.nameLen] = '_' as u8;
      copyBytes(buf + ((stInfo.nameLen + 1) as usize), mPtr, mLen);
      (buf as u8*)[fullLen] = 0 as u8;
      let fnPtr = this.findFunction(buf, fullLen);
      if (fnPtr != 0) {
        scratchReset(m);
        return fnPtr;
      }
      curId = stInfo.baseStructId; }
      hops += 1;
    }
    scratchReset(m);
    return 0;
  }

  findStructOperatorMethod(stId: i32, mPtr: usize, mLen: i32, rhsTy: i32, rhsNode: AstNode?): usize {
    let exactPtr = this.findStructMethod(stId, mPtr, mLen);
    if (exactPtr != 0) return exactPtr;
    let curId = stId;
    let hops = 0;
    let uRhs = this.unwrapNewtype(rhsTy);
    let m = scratchMark();
    while (curId >= 0 && hops < 16) {
      let stPtr = this.findStructById(curId);
      if (stPtr == 0) break;
      unsafe { let stInfo = (stPtr as StructInfo);
      let prefixLen = stInfo.nameLen + 1 + mLen + 6; // `<Owner>_<op>__ov__`
      let buf = scratchAlloc((prefixLen + 1) as usize);
      copyBytes(buf, stInfo.namePtr, stInfo.nameLen);
      (buf as u8*)[stInfo.nameLen] = '_' as u8;
      copyBytes(buf + ((stInfo.nameLen + 1) as usize), mPtr, mLen);
      copyBytes(buf + ((stInfo.nameLen + 1 + mLen) as usize), "__ov__" as usize, 6);
      (buf as u8*)[prefixLen] = 0 as u8;
      let fPtr = this.firstFn;
      while (fPtr != 0) {
        let fi = fPtr as FunctionInfo;
        if (
          fi.paramCount == 2 &&
          fi.paramTypesPtr != 0 &&
          fi.nameLen > prefixLen &&
          bytesSliceEqual(fi.namePtr, prefixLen, buf, prefixLen)
        ) {
          let p1Ty = (fi.paramTypesPtr as i32*)[1];
          let uP1 = this.unwrapNewtype(p1Ty);
          if (uP1 == uRhs || (rhsNode != null && this.isCompatibleWithExpr(p1Ty, rhsTy, rhsNode))) {
            scratchReset(m);
            return fPtr;
          }
        }
        fPtr = fi.next;
      }
      curId = stInfo.baseStructId; }
      hops += 1;
    }
    scratchReset(m);
    return 0;
  }

  structImplementsInterface(stId: i32, ifacePtr: usize, ifaceLen: i32): bool {
    let curId = stId;
    let hops = 0;
    while (curId >= 0 && hops < 16) {
      let stPtr = this.findStructById(curId);
      if (stPtr == 0) break;
      unsafe { let stInfo = (stPtr as StructInfo);
      let dn = stInfo.nodePtr;
      if (dn != null) {
        let t = dn.typeNode;
        while (t != null) {
          if (t.kind == NodeKind.TypeNamed) {
            if (bytesSliceEqual(t.namePtr, t.nameLen, ifacePtr, ifaceLen)) return true;
            if (
              t.nameLen > ifaceLen + 2 &&
              bytesSliceEqual(t.namePtr, ifaceLen, ifacePtr, ifaceLen) &&
              (t.namePtr as u8*)[ifaceLen] == ('_' as u8) &&
              (t.namePtr as u8*)[ifaceLen + 1] == ('_' as u8)
            ) {
              return true;
            }
          }
          t = t.next;
        }
      }
      curId = stInfo.baseStructId; }
      hops += 1;
    }
    return false;
  }

  checkExprUnary(node: AstNode): i32 {
    let k = node.kind;
    let prevAddrIdx = gAddrOfIndexNode;
    if (node.op == TK_AMP && node.left != null && node.left.kind == NodeKind.Index) {
      gAddrOfIndexNode = node.left;
    }
    let t = this.checkExpr(node.left);
    gAddrOfIndexNode = prevAddrIdx;
    if (t == TY_ERROR) {
      node.resolvedType = TY_ERROR;
      return TY_ERROR;
    }
    let ut = this.unwrapNewtype(t);
    if (node.op == TK_STAR) {
      if (!isPtrType(ut) && !isStructId(ut)) {
        checkErrorCode(node, CheckError.InvalidOp, 0, t);
      } else if (isPtrType(ut) && !isInUnsafeScope() && !isUnsafeExemptFile(node.fileId)) {
        diagErrorAtFileId(
          node.fileId,
          node.line,
          node.col,
          String.fromCString("raw pointer dereference requires an 'unsafe' block or 'unsafe function'" as usize)
        );
      }
      let derefTy = ptrElemType( ut if isNewtypeId(t) else t);
      node.resolvedType = this.unwrapPhysicalType(derefTy);
      return derefTy;
    }
    if (node.op == TK_AMP) {
      let target = node.left;
      if (target != null) {
        if (target.kind == NodeKind.Ident) {
          let lp = this.findLocal(target.namePtr, target.nameLen);
          unsafe { if (lp != 0) (lp as LocalInfo).initialized = 1; }
        }
        if (target.kind == NodeKind.Index) {
          let ptrTy = makePtrType(t);
          if (this.writeEmitMeta) {
            let elemSize = target.resolvedIdx if target.resolvedIdx > 0 else 4;
            let offsetExpr = target.right;
            if (elemSize != 1) {
              let mul = newNode(NodeKind.Binary, node.line, node.col);
              mul.op = TK_STAR;
              mul.left = target.right;
              let sz = newNode(NodeKind.Int, node.line, node.col);
              sz.intVal = elemSize;
              sz.intVal64 = elemSize as i64;
              sz.resolvedType = TY_I32;
              mul.right = sz;
              mul.intVal = TY_I32;
              mul.resolvedType = TY_I32;
              offsetExpr = mul;
            }
            node.kind = NodeKind.Binary;
            node.op = TK_PLUS;
            node.left = target.left;
            node.right = offsetExpr;
            node.intVal = TY_USIZE;
          }
          node.resolvedType = ptrTy;
          return ptrTy;
        }
        if (target.kind == NodeKind.Member) {
          let ptrTy = makePtrType(t);
          if (this.writeEmitMeta) {
            let off = newNode(NodeKind.Int, node.line, node.col);
            off.intVal = target.resolvedIdx;
            off.intVal64 = target.resolvedIdx as i64;
            off.resolvedType = TY_I32;
            node.kind = NodeKind.Binary;
            node.op = TK_PLUS;
            node.left = target.left;
            node.right = off;
            node.intVal = TY_USIZE;
          }
          node.resolvedType = ptrTy;
          return ptrTy;
        }
      }
      checkError(node);
      return TY_USIZE;
    }
    if (node.op == TK_TILDE) {
      if (ut == TY_F64 || ut == TY_F32 || isHalfFloatType(ut) || isUnitType(ut) || ut == TY_VOID || ut == TY_STR || ut == TY_NULL || isNullableType(ut) || isStructId(ut) || isTypedPtr(ut)) {
        checkErrorCode(node, CheckError.InvalidOp, 0, t);
      }
    } else if (node.op == TK_MINUS) {
      let lNode = node.left;
      if (isStructId(ut)) {
        let negFnPtr = this.findStructMethod(ut - TY_STRUCT_BASE, "neg" as usize, 3);
        if (negFnPtr != 0) {
          unsafe { let fnInfo = (negFnPtr as FunctionInfo);
          if (fnInfo.paramCount == 1 && lNode != null) {
            if (this.writeEmitMeta) {
              let idNode = newNode(NodeKind.Ident, node.line, node.col);
              idNode.namePtr = fnInfo.namePtr;
              idNode.nameLen = fnInfo.nameLen;
              lNode.next = null;
              node.kind = NodeKind.Call;
              node.op = 0;
              node.left = idNode;
              node.right = null;
              node.firstChild = lNode;
            }
            node.resolvedIdx = fnInfo.wasmIdx;
            node.resolvedType = this.unwrapPhysicalType(fnInfo.retType);
            return fnInfo.retType;
          } }
        }
      }
      if (ut == TY_VOID || ut == TY_BOOL || ut == TY_STR || ut == TY_NULL || isNullableType(ut) || isStructId(ut) || isPtrType(ut)) {
        checkErrorCode(node, CheckError.InvalidOp, 0, t);
      } else if (!isNewtypeId(t) && lNode != null && lNode.kind == NodeKind.Int) {
        let inner = lNode;
        let iv64 = inner.intVal64 if (inner.intVal64 as i32) == inner.intVal else (inner.intVal as i64);
        let neg64 = (0 as i64) - iv64;
        node.kind = NodeKind.Int;
        node.intVal = neg64 as i32;
        node.intVal64 = neg64;
        node.left = null;
        let maxU32 = ((1 as i64) << (32 as i64)) - (1 as i64);
        let minI32 = (0 as i64) - ((1 as i64) << (31 as i64));
        if (neg64 > maxU32 || neg64 < minI32) {
          node.resolvedType = TY_I64;
          return TY_I64;
        }
        node.resolvedType = TY_I32;
        return TY_I32;
      }
    } else if (node.op == TK_BANG) {
      if (ut == TY_VOID) {
        checkErrorCode(node, CheckError.InvalidOp, 0, t);
      }
    }
    node.resolvedType = this.unwrapPhysicalType(t);
    if ((node.op == TK_MINUS || node.op == TK_TILDE) && this.isRefinedNewtype(t)) {
      return this.unwrapNewtype(t);
    }
    return t;
  }

  checkExprBinary(node: AstNode): i32 {
    let k = node.kind;
    let op = node.op;
    let lt = this.checkExpr(node.left);
    let rt = TY_VOID;
    if (op == TK_ANDAND) {
      this.scopeDepth += 1;
      this.pushNarrowedFromCond(node.left, 1);
      rt = this.checkExpr(node.right);
      this.popScopeLocals(this.scopeDepth);
      this.scopeDepth -= 1;
    } else if (op == TK_OROR) {
      this.scopeDepth += 1;
      this.pushNarrowedFromCond(node.left, 0);
      rt = this.checkExpr(node.right);
      this.popScopeLocals(this.scopeDepth);
      this.scopeDepth -= 1;
    } else {
      rt = this.checkExpr(node.right);
    }
    if (lt == TY_ERROR || rt == TY_ERROR) {
      node.resolvedType = TY_ERROR;
      return TY_ERROR;
    }
    let ult = this.unwrapNewtype(lt);
    let urt = this.unwrapNewtype(rt);
    // Operator overloading interfaces (`Add`/`Sub`/`Mul`/`Div`/`Rem`)
    if (isStructId(ult) && (op == TK_PLUS || op == TK_MINUS || op == TK_STAR || op == TK_SLASH || op == TK_PERCENT)) {
      let mPtr = "add" as usize;
      switch (op) {
        case TK_MINUS: { mPtr = "sub" as usize; break; }
        case TK_STAR: { mPtr = "mul" as usize; break; }
        case TK_SLASH: { mPtr = "div" as usize; break; }
        case TK_PERCENT: { mPtr = "rem" as usize; break; }
        default: break;
      }
      let opFnPtr = this.findStructOperatorMethod(ult - TY_STRUCT_BASE, mPtr, 3, rt, node.right);
      if (opFnPtr != 0) {
        unsafe { let fnInfo = (opFnPtr as FunctionInfo);
        let lhsNode = node.left;
        let rhsNode = node.right;
        if (fnInfo.paramCount == 2 && lhsNode != null && rhsNode != null) {
          let p1Ty = (fnInfo.paramTypesPtr as i32*)[1] if fnInfo.paramTypesPtr != 0 else TY_ERROR;
          if (p1Ty != TY_ERROR && !this.isCompatibleWithExpr(p1Ty, rt, rhsNode)) {
            checkErrorCode(rhsNode, CheckError.ArgTypeMismatch, p1Ty, rt);
          } else if (p1Ty != TY_ERROR) {
            let uP1 = this.unwrapNewtype(p1Ty);
            if ((uP1 == TY_I64 || uP1 == TY_U64 || isInt128Type(uP1)) && rhsNode.kind == NodeKind.Int) {
              rhsNode.resolvedType = this.unwrapPhysicalType(uP1);
            } else if ((uP1 == TY_F32 || isHalfFloatType(uP1)) && isFloatLiteralExpr(rhsNode)) {
              coerceFloatLiteralToType(rhsNode, uP1);
            }
          }
          if (this.writeEmitMeta) {
            let idNode = newNode(NodeKind.Ident, node.line, node.col);
            idNode.namePtr = fnInfo.namePtr;
            idNode.nameLen = fnInfo.nameLen;
            lhsNode.next = rhsNode;
            rhsNode.next = null;
            node.kind = NodeKind.Call;
            node.op = 0;
            node.left = idNode;
            node.right = null;
            node.firstChild = lhsNode;
          }
          node.resolvedIdx = fnInfo.wasmIdx;
          node.resolvedType = this.unwrapPhysicalType(fnInfo.retType);
          return fnInfo.retType;
        } }
      }
    }
    // `Ord` comparison operators (`<`, `<=`, `>`, `>=`) -> `lhs.compare(rhs) <op> 0`
    if (isStructId(ult) && (op == TK_LT || op == TK_LTE || op == TK_GT || op == TK_GTE)) {
      let cmpFnPtr = this.findStructOperatorMethod(ult - TY_STRUCT_BASE, "compare" as usize, 7, rt, node.right);
      if (cmpFnPtr != 0) {
        unsafe { let fnInfo = (cmpFnPtr as FunctionInfo);
        let lhsNode = node.left;
        let rhsNode = node.right;
        if (fnInfo.paramCount == 2 && lhsNode != null && rhsNode != null) {
          let p1Ty = (fnInfo.paramTypesPtr as i32*)[1] if fnInfo.paramTypesPtr != 0 else TY_ERROR;
          if (p1Ty != TY_ERROR && !this.isCompatibleWithExpr(p1Ty, rt, rhsNode)) {
            checkErrorCode(rhsNode, CheckError.ArgTypeMismatch, p1Ty, rt);
          } else if (p1Ty != TY_ERROR) {
            let uP1 = this.unwrapNewtype(p1Ty);
            if ((uP1 == TY_I64 || uP1 == TY_U64 || isInt128Type(uP1)) && rhsNode.kind == NodeKind.Int) {
              rhsNode.resolvedType = this.unwrapPhysicalType(uP1);
            } else if ((uP1 == TY_F32 || isHalfFloatType(uP1)) && isFloatLiteralExpr(rhsNode)) {
              coerceFloatLiteralToType(rhsNode, uP1);
            }
          }
          let cmpRetPhys = this.unwrapPhysicalType(fnInfo.retType);
          if (cmpRetPhys != TY_ERROR && cmpRetPhys != TY_I32) {
            checkErrorCode(node, CheckError.TypeMismatch, TY_I32, fnInfo.retType);
          }
          if (this.writeEmitMeta) {
            let idNode = newNode(NodeKind.Ident, node.line, node.col);
            idNode.namePtr = fnInfo.namePtr;
            idNode.nameLen = fnInfo.nameLen;
            let callNode = newNode(NodeKind.Call, node.line, node.col);
            lhsNode.next = rhsNode;
            rhsNode.next = null;
            callNode.left = idNode;
            callNode.firstChild = lhsNode;
            callNode.resolvedIdx = fnInfo.wasmIdx;
            callNode.resolvedType = this.unwrapPhysicalType(fnInfo.retType);
            let zeroNode = newNode(NodeKind.Int, node.line, node.col);
            zeroNode.intVal = 0;
            zeroNode.intVal64 = 0 as i64;
            zeroNode.resolvedType = TY_I32;
            node.left = callNode;
            node.right = zeroNode;
            node.intVal = TY_I32;
          }
          node.resolvedType = TY_BOOL;
          return TY_BOOL;
        } }
      }
    }
    // `Eq` equality operators (`==`, `!=`) for structs/classes explicitly implementing `Eq` (and `String`)
    let isEqStruct = false;
    if (isStructId(ult) && (op == TK_EQEQ || op == TK_NEQ) && urt != TY_NULL) {
      if (this.structImplementsInterface(ult - TY_STRUCT_BASE, "Eq" as usize, 2)) {
        isEqStruct = true;
      } else {
        let eqStPtr = this.findStructById(ult - TY_STRUCT_BASE);
        if (eqStPtr != 0) {
          unsafe { let eqStInfo = (eqStPtr as StructInfo);
          if (eqStInfo.nameLen == 6 && bytesSliceEqual(eqStInfo.namePtr, 6, "String" as usize, 6)) {
            isEqStruct = true;
          } }
        }
      }
    }
    if (isEqStruct) {
      let eqFnPtr = this.findStructOperatorMethod(ult - TY_STRUCT_BASE, "equals" as usize, 6, rt, node.right);
      if (eqFnPtr != 0) {
        unsafe { let fnInfo = (eqFnPtr as FunctionInfo);
        let lhsNode = node.left;
        let rhsNode = node.right;
        if (fnInfo.paramCount == 2 && lhsNode != null && rhsNode != null) {
          let p1Ty = (fnInfo.paramTypesPtr as i32*)[1] if fnInfo.paramTypesPtr != 0 else TY_ERROR;
          if (p1Ty != TY_ERROR && !this.isCompatibleWithExpr(p1Ty, rt, rhsNode)) {
            checkErrorCode(rhsNode, CheckError.ArgTypeMismatch, p1Ty, rt);
          } else if (p1Ty != TY_ERROR) {
            let uP1 = this.unwrapNewtype(p1Ty);
            if ((uP1 == TY_I64 || uP1 == TY_U64 || isInt128Type(uP1)) && rhsNode.kind == NodeKind.Int) {
              rhsNode.resolvedType = this.unwrapPhysicalType(uP1);
            } else if ((uP1 == TY_F32 || isHalfFloatType(uP1)) && isFloatLiteralExpr(rhsNode)) {
              coerceFloatLiteralToType(rhsNode, uP1);
            }
          }
          let eqRetPhys = this.unwrapPhysicalType(fnInfo.retType);
          if (eqRetPhys != TY_ERROR && eqRetPhys != TY_BOOL) {
            checkErrorCode(node, CheckError.TypeMismatch, TY_BOOL, fnInfo.retType);
          }
          if (this.writeEmitMeta) {
            let idNode = newNode(NodeKind.Ident, node.line, node.col);
            idNode.namePtr = fnInfo.namePtr;
            idNode.nameLen = fnInfo.nameLen;
            lhsNode.next = rhsNode;
            rhsNode.next = null;
            if (op == TK_EQEQ) {
              node.kind = NodeKind.Call;
              node.op = 0;
              node.left = idNode;
              node.right = null;
              node.firstChild = lhsNode;
              node.resolvedIdx = fnInfo.wasmIdx;
            } else {
              let callNode = newNode(NodeKind.Call, node.line, node.col);
              callNode.left = idNode;
              callNode.firstChild = lhsNode;
              callNode.resolvedIdx = fnInfo.wasmIdx;
              callNode.resolvedType = TY_BOOL;
              node.kind = NodeKind.Unary;
              node.op = TK_BANG;
              node.left = callNode;
              node.right = null;
            }
          }
          node.resolvedType = TY_BOOL;
          return TY_BOOL;
        } }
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
    let isLog = op == TK_ANDAND || op == TK_OROR;
    let lIsUnit = isUnitType(ult);
    let rIsUnit = isUnitType(urt);
    let lDim = unitDim(ult);
    let rDim = unitDim(urt);
    if (ult == TY_VOID || urt == TY_VOID) {
      checkErrorCode(node, CheckError.TypeMismatch, urt if ult == TY_VOID else ult, TY_VOID);
    } else if (isNewtypeId(lt) && isNewtypeId(rt) && !this.isCompatibleType(lt, rt)) {
      checkErrorCode(node, CheckError.TypeMismatch, lt, rt);
    } else if (!isCmp && !isLog) {
      if (ult == TY_NULL || urt == TY_NULL) {
        checkErrorCode(node, CheckError.InvalidOp, 0, TY_NULL);
      } else if (isNullableType(ult) || isNullableType(urt)) {
        checkErrorCode(node, CheckError.InvalidOp, 0, ult if isNullableType(ult) else urt);
      } else if (ult == TY_STR || urt == TY_STR) {
        checkErrorCode(node, CheckError.InvalidOp, 0, TY_STR);
      } else if (ult == TY_BOOL || urt == TY_BOOL) {
        checkErrorCode(node, CheckError.InvalidOp, 0, TY_BOOL);
      } else if (isStructId(ult) || isStructId(urt)) {
        checkErrorCode(node, CheckError.TypeMismatch, lt, rt);
      } else if (isTypedPtr(urt) && !isPtrType(ult)) {
        checkErrorCode(node, CheckError.TypeMismatch, lt, rt);
      } else if (isTypedPtr(ult) && (op != TK_PLUS && op != TK_MINUS)) {
        checkErrorCode(node, CheckError.InvalidOp, 0, ult);
      } else if (isTypedPtr(ult) && op == TK_PLUS && isTypedPtr(urt)) {
        checkErrorCode(node, CheckError.InvalidOp, 0, ult);
      } else if (!isPtrType(ult) && urt == TY_USIZE) {
        checkErrorCode(node, CheckError.TypeMismatch, lt, rt);
      } else if ((lIsUnit || rIsUnit) && (op == TK_PLUS || op == TK_MINUS) && lDim != rDim) {
        checkErrorCode(node, CheckError.TypeMismatch, lt, rt);
      }
      let rNode = node.right;
      if (rNode != null) {
        if (
          (op == TK_SLASH || op == TK_PERCENT) &&
          rNode.kind == NodeKind.Int &&
          rNode.intVal == 0 &&
          ((rNode.intVal64 as i32) != 0 || rNode.intVal64 == (0 as i64))
        ) {
          checkErrorCode(node, CheckError.InvalidOp, 0, ult);
        }
        if (op == TK_SHL || op == TK_SHR) {
          let maxBits = 128 if isInt128Type(ult) else (64 if (ult == TY_I64 || ult == TY_U64) else 32);
          if (rNode.kind == NodeKind.Int) {
            let rVal64 = rNode.intVal64 if (rNode.intVal64 as i32) == rNode.intVal else (rNode.intVal as i64);
            if (rVal64 < (0 as i64) || rVal64 >= (maxBits as i64)) {
              checkErrorCode(node, CheckError.InvalidOp, 0, ult);
            }
          } else if (rNode.kind == NodeKind.Unary && rNode.op == TK_MINUS) {
            let inner = rNode.left;
            if (inner != null && inner.kind == NodeKind.Int && inner.intVal > 0) {
              checkErrorCode(node, CheckError.InvalidOp, 0, ult);
            }
          }
        }
      }
    } else if (isCmp) {
      let lN = node.left;
      let rN = node.right;
      if (ult == TY_NULL || urt == TY_NULL) {
        if (op != TK_EQEQ && op != TK_NEQ) {
          checkErrorCode(node, CheckError.InvalidOp, 0, TY_NULL);
        } else {
          let other = urt if ult == TY_NULL else ult;
          let okNullCmp = (
            other == TY_NULL ||
            isNullableType(other) ||
            isPtrType(other) ||
            other == TY_USIZE ||
            isStructId(other) ||
            other == TY_STR
          );
          if (!okNullCmp) {
            checkErrorCode(node, CheckError.TypeMismatch, lt, rt);
          }
        }
      } else if (isNullableType(ult) || isNullableType(urt)) {
        if (op != TK_EQEQ && op != TK_NEQ) {
          checkErrorCode(node, CheckError.InvalidOp, 0, ult if isNullableType(ult) else urt);
        } else if (isNullableType(ult) && isNullableType(urt)) {
          if (!this.isCompatibleType(ult, urt) && !this.isCompatibleType(urt, ult)) {
            checkErrorCode(node, CheckError.TypeMismatch, lt, rt);
          }
        } else {
          let isZeroNullCmp = (
            (isNullableType(ult) && rN != null && isNullLitExpr(rN)) ||
            (isNullableType(urt) && lN != null && isNullLitExpr(lN))
          );
          if (!isZeroNullCmp && !this.isCompatibleType(ult, urt) && !this.isCompatibleType(urt, ult)) {
            checkErrorCode(node, CheckError.TypeMismatch, lt, rt);
          }
        }
      } else if (ult == TY_STR || urt == TY_STR) {
        if ((ult == TY_STR && urt != TY_STR && !isPtrType(urt)) || (urt == TY_STR && ult != TY_STR && !isPtrType(ult))) {
          checkErrorCode(node, CheckError.TypeMismatch, lt, rt);
        } else if (op != TK_EQEQ && op != TK_NEQ) {
          checkErrorCode(node, CheckError.InvalidOp, 0, TY_STR);
        }
      } else if ((isTypedPtr(ult) && !isPtrType(urt)) || (!isPtrType(ult) && isTypedPtr(urt))) {
        let isNullLit = (
          (isTypedPtr(ult) && rN != null && rN.kind == NodeKind.Int && rN.intVal == 0 && ((rN.intVal64 as i32) != 0 || rN.intVal64 == (0 as i64))) ||
          (isTypedPtr(urt) && lN != null && lN.kind == NodeKind.Int && lN.intVal == 0 && ((lN.intVal64 as i32) != 0 || lN.intVal64 == (0 as i64)))
        );
        if (!isNullLit || (op != TK_EQEQ && op != TK_NEQ)) {
          checkErrorCode(node, CheckError.TypeMismatch, lt, rt);
        }
      } else if ((isStructId(ult) || isStructId(urt)) && (op != TK_EQEQ && op != TK_NEQ)) {
        checkErrorCode(node, CheckError.InvalidOp, 0, lt if isStructId(ult) else rt);
      } else if ((lIsUnit || rIsUnit) && lDim != rDim) {
        checkErrorCode(node, CheckError.TypeMismatch, lt, rt);
      }
    }
    let pUlt = this.unwrapPhysicalType(ult);
    let pUrt = this.unwrapPhysicalType(urt);
    let opTy = pUlt;
    if (pUlt == TY_F64 || pUrt == TY_F64) opTy = TY_F64;
    else if (pUlt == TY_F32 || pUrt == TY_F32) opTy = TY_F32;
    else if (isHalfFloatType(pUlt) && isHalfFloatType(pUrt) && pUlt != pUrt) opTy = TY_F32;
    else if (pUlt == TY_F16 || pUrt == TY_F16) opTy = TY_F16;
    else if (pUlt == TY_BF16 || pUrt == TY_BF16) opTy = TY_BF16;
    else if (pUlt == TY_U128 || pUrt == TY_U128) opTy = TY_U128;
    else if (pUlt == TY_I128 || pUrt == TY_I128) opTy = TY_I128;
    else if (pUlt == TY_U64 || pUrt == TY_U64) opTy = TY_U64;
    else if (pUlt == TY_I64 || pUrt == TY_I64) opTy = TY_I64;
    if (opTy == TY_I64 || opTy == TY_U64 || isInt128Type(opTy)) {
      let lNode = node.left;
      let rNode = node.right;
      if (lNode != null && lNode.kind == NodeKind.Int && lNode.resolvedType != opTy && lNode.resolvedType != TY_I64 && lNode.resolvedType != TY_U64 && !isInt128Type(lNode.resolvedType)) {
        lNode.resolvedType = opTy;
      }
      if (rNode != null && rNode.kind == NodeKind.Int && op != TK_SHL && op != TK_SHR && rNode.resolvedType != opTy && rNode.resolvedType != TY_I64 && rNode.resolvedType != TY_U64 && !isInt128Type(rNode.resolvedType)) {
        rNode.resolvedType = opTy;
      }
    }
    if (
      (opTy == TY_F64 || opTy == TY_F32 || isHalfFloatType(opTy)) &&
      (op == TK_AMP || op == TK_PIPE || op == TK_CARET || op == TK_SHL || op == TK_SHR || op == TK_PERCENT)
    ) {
      checkErrorCode(node, CheckError.InvalidOp, 0, opTy);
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
    if (lIsUnit || rIsUnit) {
      if (op == TK_PLUS || op == TK_MINUS) return makeUnitType(opTy, lDim if lIsUnit else rDim);
      if (op == TK_STAR) {
        let resDim = dimAdd(lDim, rDim);
        if (resDim == DIM_OVERFLOW) {
          checkErrorCode(node, CheckError.DimOverflow, 0, 0);
          node.resolvedType = TY_ERROR;
          return TY_ERROR;
        }
        return makeUnitType(opTy, resDim);
      }
      if (op == TK_SLASH) {
        let resDim = dimSub(lDim, rDim);
        if (resDim == DIM_OVERFLOW) {
          checkErrorCode(node, CheckError.DimOverflow, 0, 0);
          node.resolvedType = TY_ERROR;
          return TY_ERROR;
        }
        return makeUnitType(opTy, resDim);
      }
    }
    if (lt == rt && isNewtypeId(lt)) {
      if (this.isRefinedNewtype(lt)) return this.unwrapNewtype(lt);
      return lt;
    }
    return opTy;
  }

  checkExprTernary(node: AstNode): i32 {
    let k = node.kind;
    let condNode = node.left;
    let condTy = this.unwrapNewtype(this.checkExpr(condNode));
    if (condNode != null && condTy != TY_ERROR && (condTy == TY_VOID || condTy == TY_STR || isStructId(condTy))) {
      checkErrorCode(condNode, CheckError.TypeMismatch, TY_BOOL, condTy);
    }
    let vboxNonNullGuard = false;
    if (condNode != null && condNode.kind == NodeKind.Binary && condNode.op == TK_NEQ) {
      let cl = condNode.left;
      let cr = condNode.right;
      let guardId: AstNode? = null;
      if (cl != null && cr != null && cl.kind == NodeKind.Ident && isNullLitExpr(cr)) {
        guardId = cl;
      } else if (cl != null && cr != null && cr.kind == NodeKind.Ident && isNullLitExpr(cl)) {
        guardId = cr;
      }
      if (guardId != null && isVboxCallOnIdent(node.right, guardId)) {
        let gLPtr = this.findLocal(guardId.namePtr, guardId.nameLen);
        unsafe { if (gLPtr != 0 && !isNullableType((gLPtr as LocalInfo).typeId)) {
          vboxNonNullGuard = true;
        } }
      }
    }
    let nSnap = 0;
    let curLoc = this.firstLocal;
    while (curLoc != 0) {
      nSnap += 1;
      unsafe { curLoc = (curLoc as LocalInfo).next; }
    }
    let snapMark = scratchMark();
    let snapPtrs = 0 as usize*;
    let snapConsumed = 0 as i32*;
    let thenConsumed = 0 as i32*;
    if (nSnap > 0) {
      unsafe { snapPtrs = scratchAlloc((nSnap as usize) * sizeof(usize)) as usize*;
      snapConsumed = scratchAlloc((nSnap as usize) * 4) as i32*;
      thenConsumed = scratchAlloc((nSnap as usize) * 4) as i32*; }
      let si = 0;
      curLoc = this.firstLocal;
      while (curLoc != 0 && si < nSnap) {
        unsafe { let l = (curLoc as LocalInfo);
        snapPtrs[si] = curLoc;
        snapConsumed[si] = l.consumed;
        si += 1;
        curLoc = l.next; }
      }
      nSnap = si;
    }

    this.scopeDepth += 1;
    this.pushNarrowedFromCond(condNode, 1);
    let tt = this.checkExpr(node.right);
    this.popScopeLocals(this.scopeDepth);
    this.scopeDepth -= 1;

    if (nSnap > 0) {
      for (let k2 = 0; k2 < nSnap; k2++) {
        unsafe { let lp = (snapPtrs[k2] as LocalInfo);
        thenConsumed[k2] = lp.consumed;
        lp.consumed = snapConsumed[k2]; }
      }
    }

    this.scopeDepth += 1;
    this.pushNarrowedFromCond(condNode, 0);
    let et = this.checkExpr(node.extra);
    this.popScopeLocals(this.scopeDepth);
    this.scopeDepth -= 1;

    if (nSnap > 0) {
      let thenLive = tt != TY_NEVER;
      let elseLive = et != TY_NEVER;
      for (let k3 = 0; k3 < nSnap; k3++) {
        unsafe { let lp = (snapPtrs[k3] as LocalInfo);
        if (thenLive && elseLive) {
          lp.consumed = 1 if (thenConsumed[k3] != 0 || lp.consumed != 0) else 0;
        } else if (thenLive && !elseLive) {
          lp.consumed = thenConsumed[k3];
        } else if (!thenLive && !elseLive) {
          lp.consumed = snapConsumed[k3];
        } }
      }
    }
    scratchReset(snapMark);

    if (tt == TY_ERROR || et == TY_ERROR) {
      node.resolvedType = TY_ERROR;
      return TY_ERROR;
    }
    let utt = this.unwrapNewtype(tt);
    let uet = this.unwrapNewtype(et);
    let resTy = tt;
    let rNode = node.right;
    let eNode = node.extra;
    if (tt == TY_NEVER) {
      resTy = et;
    } else if (et == TY_NEVER) {
      resTy = tt;
    } else if (
      tt == TY_NULL &&
      et != TY_NULL &&
      (isStructId(uet) || isPtrType(uet) || isNullableType(uet) || uet == TY_STR || uet == TY_I32 || uet == TY_I64 || uet == TY_F64 || uet == TY_BOOL || uet == TY_U32 || uet == TY_U8 || uet == TY_U64 || uet == TY_F32 || isHalfFloatType(uet) || isInt128Type(uet))
    ) {
      resTy = makeNullableType(et);
    } else if (
      et == TY_NULL &&
      tt != TY_NULL &&
      (isStructId(utt) || isPtrType(utt) || isNullableType(utt) || utt == TY_STR || utt == TY_I32 || utt == TY_I64 || utt == TY_F64 || utt == TY_BOOL || utt == TY_U32 || utt == TY_U8 || utt == TY_U64 || utt == TY_F32 || isHalfFloatType(utt) || isInt128Type(utt))
    ) {
      if (vboxNonNullGuard && !isNullableType(tt)) {
        resTy = tt;
      } else {
        resTy = makeNullableType(tt);
      }
    } else if (
      tt == TY_I32 &&
      (isStructId(uet) || isPtrType(uet)) &&
      rNode != null &&
      rNode.kind == NodeKind.Int &&
      rNode.intVal == 0 &&
      ((rNode.intVal64 as i32) != 0 || rNode.intVal64 == (0 as i64))
    ) {
      resTy = et;
    } else if (
      et == TY_I32 &&
      (isStructId(utt) || isPtrType(utt)) &&
      eNode != null &&
      eNode.kind == NodeKind.Int &&
      eNode.intVal == 0 &&
      ((eNode.intVal64 as i32) != 0 || eNode.intVal64 == (0 as i64))
    ) {
      resTy = tt;
    } else if (this.isCompatibleType(tt, et)) {
      resTy = tt;
    } else if (this.isCompatibleType(et, tt)) {
      resTy = et;
    } else {
      checkErrorCode(node, CheckError.TypeMismatch, tt, et);
    }
    node.resolvedType = this.unwrapPhysicalType(resTy);
    return resTy;
  }

  checkExprAssign(node: AstNode): i32 {
    let k = node.kind;
    let lhsNode = node.left;
    if (lhsNode == null) {
      checkErrorCode(node, CheckError.InvalidAssign, 0, 0);
      return TY_ERROR;
    }
    let isDeref = lhsNode.kind == NodeKind.Unary && lhsNode.op == TK_STAR;
    if (!this.inSymBlock && lhsNode.kind != NodeKind.Ident && lhsNode.kind != NodeKind.Member && lhsNode.kind != NodeKind.Index && !isDeref) {
      checkErrorCode(node, CheckError.InvalidAssign, 0, 0);
    }
    if (this.isSsa && lhsNode.kind == NodeKind.Ident) {
      // SSA variables are single-assignment only
      checkErrorCode(lhsNode, CheckError.SsaReassign, 0, 0);
    }
    let lhsLocalIdx = -1;
    let lhsWasConsumed = 0;
    if (lhsNode.kind == NodeKind.Ident) {
      let lp = this.findLocal(lhsNode.namePtr, lhsNode.nameLen);
      if (lp != 0) {
        unsafe { let l = (lp as LocalInfo);
        if (l.isConst != 0) {
          diagErrorAtFileId(lhsNode.fileId, lhsNode.line, lhsNode.col, "cannot assign to const variable");
        }
        let mCur = this.firstLocal;
        while (mCur != 0) {
          let ml = (mCur as LocalInfo);
          if (ml.localIdx == l.localIdx) ml.isMutated = 1;
          mCur = ml.next;
        }
        l.initialized = 1;
        lhsLocalIdx = l.localIdx;
        if (node.op == TK_EQ) {
          lhsWasConsumed = l.consumed;
          l.consumed = 0;
        } }
      } else {
        let gp = this.findGlobal(lhsNode.namePtr, lhsNode.nameLen);
        unsafe { if (gp != 0 && (gp as GlobalInfo).isConst != 0) {
          diagErrorAtFileId(lhsNode.fileId, lhsNode.line, lhsNode.col, "cannot assign to const variable");
        } }
      }
    }
    let prevInAssignLhs = this.inAssignLhs;
    if (lhsNode.kind == NodeKind.Member && node.op == TK_EQ) this.inAssignLhs = true;
    let lt = this.checkExpr(lhsNode);
    this.inAssignLhs = prevInAssignLhs;
    if ((isDeref || lhsNode.kind == NodeKind.Index || lhsNode.kind == NodeKind.Member) && lhsNode.left != null && isReadonlyPtr(lhsNode.left.resolvedType)) {
      diagErrorAtFileId(lhsNode.fileId, lhsNode.line, lhsNode.col, "cannot write through readonly pointer");
    }
    if (lhsNode.kind == NodeKind.Member && !this.inConstructor && lhsNode.left != null) {
      let objTy = this.unwrapNewtype(lhsNode.left.resolvedType);
      if (isTypedPtr(objTy)) objTy = this.unwrapNewtype(ptrElemType(objTy));
      if (isStructId(objTy)) {
        let stPtrRo = this.findStructById(objTy - TY_STRUCT_BASE);
        if (stPtrRo != 0) {
          unsafe { let fCurRo = (stPtrRo as StructInfo).firstField;
          while (fCurRo != 0) {
            let fiRo = (fCurRo as FieldInfo);
            if (bytesSliceEqual(fiRo.namePtr, fiRo.nameLen, lhsNode.namePtr, lhsNode.nameLen)) {
              if (fiRo.isReadonly != 0) {
                diagErrorAtFileId(lhsNode.fileId, lhsNode.line, lhsNode.col, "cannot assign to readonly field");
              }
              break;
            }
            fCurRo = fiRo.next;
          } }
        }
      }
    }
    let lhsWasNarrowedPath = false;
    if (!this.inSymBlock && lhsNode.kind == NodeKind.Member && node.op == TK_EQ && isNarrowablePath(lhsNode)) {
      lhsWasNarrowedPath = this.isNarrowedPath(formatNarrowPath(lhsNode));
    }
    if (lhsLocalIdx >= 0 && node.op == TK_EQ && lhsWasConsumed != 0) {
      this.setLocalConsumed(lhsLocalIdx, lhsWasConsumed);
    }
    let rt = this.checkExpr(node.right);
    if (!this.inSymBlock && node.op == TK_EQ) {
      if (lhsLocalIdx >= 0) {
        this.setLocalConsumed(lhsLocalIdx, 0);
        if (!this.writeEmitMeta && !isInUnsafeScope() && !isUnsafeExemptFile(node.fileId)) {
          borrowClearView(lhsLocalIdx);
          borrowOnOwnerMutate(lhsLocalIdx);
        }
      }
      if (!this.writeEmitMeta && node.right != null && node.right.kind == NodeKind.Ident && borrowIsAffineType(this, rt)) {
        this.markConsumedExpr(node.right);
      }
    }
    if (lt == TY_ERROR || rt == TY_ERROR) {
      node.resolvedType = TY_ERROR;
      return TY_ERROR;
    }
    let handledStructCompound = false;
    if (!this.inSymBlock && (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ)) {
      let ultOp = this.unwrapNewtype(lt);
      let rNodeOp = node.right;
      if (isStructId(ultOp) && rNodeOp != null) {
        let mPtr = "add" as usize if node.op == TK_PLUSEQ else ("sub" as usize);
        let opFnPtr = this.findStructMethod(ultOp - TY_STRUCT_BASE, mPtr, 3);
        if (opFnPtr != 0) {
          unsafe { let fnInfo = (opFnPtr as FunctionInfo);
          if (fnInfo.paramCount == 2) {
            let p1Ty = (fnInfo.paramTypesPtr as i32*)[1] if fnInfo.paramTypesPtr != 0 else TY_ERROR;
            if (p1Ty != TY_ERROR && !this.isCompatibleWithExpr(p1Ty, rt, rNodeOp)) {
              checkErrorCode(rNodeOp, CheckError.ArgTypeMismatch, p1Ty, rt);
            } else if (p1Ty != TY_ERROR) {
              let uP1 = this.unwrapNewtype(p1Ty);
              if ((uP1 == TY_I64 || uP1 == TY_U64 || isInt128Type(uP1)) && rNodeOp.kind == NodeKind.Int) {
                rNodeOp.resolvedType = this.unwrapPhysicalType(uP1);
              } else if ((uP1 == TY_F32 || isHalfFloatType(uP1)) && isFloatLiteralExpr(rNodeOp)) {
                coerceFloatLiteralToType(rNodeOp, uP1);
              }
            }
            if (fnInfo.retType != TY_ERROR && !this.isCompatibleType(lt, fnInfo.retType)) {
              checkErrorCode(node, CheckError.TypeMismatch, lt, fnInfo.retType);
            }
            if (this.writeEmitMeta) {
              let lhsCopy = cloneResolvedExpr(lhsNode, 0);
              if (lhsCopy != null) {
                let idNode = newNode(NodeKind.Ident, node.line, node.col);
                idNode.namePtr = fnInfo.namePtr;
                idNode.nameLen = fnInfo.nameLen;
                let callNode = newNode(NodeKind.Call, node.line, node.col);
                lhsCopy.next = rNodeOp;
                rNodeOp.next = null;
                callNode.left = idNode;
                callNode.firstChild = lhsCopy;
                callNode.resolvedIdx = fnInfo.wasmIdx;
                callNode.resolvedType = this.unwrapPhysicalType(fnInfo.retType);
                node.op = TK_EQ;
                node.right = callNode;
              }
            }
            handledStructCompound = true;
          } }
        }
      }
    }
    if (!handledStructCompound && !this.inSymBlock && !this.isCompatibleWithExpr(lt, rt, node.right)) {
      let handledNarrowReassign = false;
      if (lhsNode.kind == NodeKind.Ident) {
        let lp = this.findLocal(lhsNode.namePtr, lhsNode.nameLen);
        if (lp != 0) {
          unsafe { let l = (lp as LocalInfo);
          let origTy = this.findOriginalLocalType(l.localIdx);
          if (origTy != TY_ERROR && origTy != lt && this.isCompatibleWithExpr(origTy, rt, node.right)) {
            l.typeId = origTy;
            lt = origTy;
            handledNarrowReassign = true;
          } }
        }
      } else if (lhsNode.kind == NodeKind.Member && node.op == TK_EQ && lhsWasNarrowedPath) {
        let origFieldTy = makeNullableType(lt);
        if (this.isCompatibleWithExpr(origFieldTy, rt, node.right)) {
          lt = origFieldTy;
          handledNarrowReassign = true;
        }
      }
      if (!handledNarrowReassign) {
        checkErrorCode(node, CheckError.TypeMismatch, lt, rt);
      }
    } else if (!handledStructCompound) {
      let uLt = this.unwrapNewtype(lt);
      let rNode = node.right;
      if (rNode != null) {
        if ((uLt == TY_I64 || uLt == TY_U64 || isInt128Type(uLt)) && rNode.kind == NodeKind.Int) {
          rNode.resolvedType = this.unwrapPhysicalType(uLt);
        } else if ((uLt == TY_F32 || isHalfFloatType(uLt)) && isFloatLiteralExpr(rNode)) {
          coerceFloatLiteralToType(rNode, uLt);
        }
      }
      if (!this.inSymBlock && rNode != null) {
        if (node.op == TK_EQ) {
          node.right = this.checkRefinementValue(lt, rt, rNode, true);
        } else if ((node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) && this.isRefinedNewtype(lt)) {
          if (this.writeEmitMeta) {
            let lhsCopy = cloneResolvedExpr(lhsNode, 0);
            let bin = newNode(NodeKind.Binary, node.line, node.col);
            bin.op = TK_PLUS if node.op == TK_PLUSEQ else TK_MINUS;
            bin.left = lhsCopy;
            bin.right = rNode;
            let pLt = this.unwrapPhysicalType(uLt);
            let pRt = this.unwrapPhysicalType(this.unwrapNewtype(rt));
            let opTy = pLt;
            if (pLt == TY_F64 || pRt == TY_F64) opTy = TY_F64;
            else if (pLt == TY_F32 || pRt == TY_F32) opTy = TY_F32;
            else if (isHalfFloatType(pLt) && isHalfFloatType(pRt) && pLt != pRt) opTy = TY_F32;
            else if (pLt == TY_F16 || pRt == TY_F16) opTy = TY_F16;
            else if (pLt == TY_BF16 || pRt == TY_BF16) opTy = TY_BF16;
            else if (pLt == TY_U128 || pRt == TY_U128) opTy = TY_U128;
            else if (pLt == TY_I128 || pRt == TY_I128) opTy = TY_I128;
            else if (pLt == TY_U64 || pRt == TY_U64) opTy = TY_U64;
            else if (pLt == TY_I64 || pRt == TY_I64) opTy = TY_I64;
            bin.intVal = opTy;
            bin.resolvedType = opTy;
            node.op = TK_EQ;
            node.right = this.checkRefinementValue(lt, uLt, bin, true);
          }
        }
      }
    }
    if (!this.inSymBlock) {
      if (isNarrowablePath(lhsNode)) {
        this.invalidateNarrowedPaths(formatNarrowPath(lhsNode));
        if (lhsNode.kind == NodeKind.Member) {
          // Writing to a field through any object reference may alias another narrowed path with the same field.
          this.invalidateNarrowedField(lhsNode.namePtr, lhsNode.nameLen);
        }
      } else if (lhsNode.kind == NodeKind.Member) {
        // E.g. (*p).f = ... or arr[i].f = ...
        this.invalidateNarrowedField(lhsNode.namePtr, lhsNode.nameLen);
      } else {
        // Arbitrary pointer deref or indexed write may alias any narrowed object field.
        this.invalidateAllNarrowedPaths();
      }
    }
    node.resolvedType = this.unwrapPhysicalType(lt);
    let uLtStruct = unwrapNullable(this.unwrapNewtype(lt));
    if (
      lhsNode.kind == NodeKind.Ident &&
      lhsNode.resolvedIdx >= 0 &&
      node.op == TK_EQ &&
      isStructId(uLtStruct) &&
      rt != TY_NULL &&
      !isNullableType(rt)
    ) {
      let stp = this.findStructById(uLtStruct - TY_STRUCT_BASE);
      unsafe { if (stp != 0 && (stp as StructInfo).isValue != 0) {
        lhsNode.intVal = (stp as StructInfo).size;
      } }
    }
    return lt;
  }

  checkExprMember(node: AstNode): i32 {
    let k = node.kind;
    let lNode = node.left;
    // Support EnumName.VariantName static global lookup
    if (lNode != null && lNode.kind == NodeKind.Ident) {
      let idNode = lNode;
      if (this.findLocal(idNode.namePtr, idNode.nameLen) == 0 && this.findGlobal(idNode.namePtr, idNode.nameLen) == 0) {
        let scMark = scratchMark();
        let qLen = idNode.nameLen + 1 + node.nameLen;
        let qPtr = scratchAlloc((qLen + 1) as usize);
        let qi = 0;
        while (qi < idNode.nameLen) {
          unsafe { (qPtr as u8*)[qi] = (idNode.namePtr as u8*)[qi]; }
          qi += 1;
        }
        unsafe { (qPtr as u8*)[idNode.nameLen] = '_'; }
        qi = 0;
        while (qi < node.nameLen) {
          unsafe { (qPtr as u8*)[idNode.nameLen + 1 + qi] = (node.namePtr as u8*)[qi]; }
          qi += 1;
        }
        unsafe { (qPtr as u8*)[qLen] = 0; }
        let gPtr = this.findGlobal(qPtr, qLen);
        scratchReset(scMark);
        if (gPtr != 0) {
          unsafe { let g = (gPtr as GlobalInfo);
          node.kind = NodeKind.Ident;
          node.namePtr = g.namePtr;
          node.nameLen = g.nameLen;
          node.left = null;
          node.resolvedIdx = -(g.globalIdx + 1);
          node.resolvedType = this.unwrapPhysicalType(g.typeId);
          return g.typeId; }
        }
      }
    }
    let savedAssignLhs = this.inAssignLhs;
    this.inAssignLhs = false;
    let targetTy = this.unwrapNewtype(this.checkExpr(lNode));
    this.inAssignLhs = savedAssignLhs;
    if (targetTy == TY_ERROR) {
      node.resolvedType = TY_ERROR;
      return TY_ERROR;
    }
    if (isNullableType(targetTy)) {
      checkErrorCode(node, CheckError.NullableAccess, targetTy, targetTy);
      let nullExpr = formatNarrowPath(lNode) if (lNode != null && isNarrowablePath(lNode)) else String.new(0, 0);
      emitHabitHelp(detectNullableHabit(nullExpr, node.nameView(), false, false, node.col, node.getEndCol()));
      node.resolvedType = TY_ERROR;
      return TY_ERROR;
    }
    // Check memory.grow
    if (lNode != null && lNode.kind == NodeKind.Ident) {
      let idNode = lNode;
      if (bytesSliceEqual(idNode.namePtr, idNode.nameLen, "memory" as usize, 6)) {
        node.resolvedType = TY_I32;
        node.resolvedIdx = -1;
        return TY_I32;
      }
    }
    if (this.inSymBlock) {
      node.resolvedType = TY_F64;
      return TY_F64;
    }
    if (isTypedPtr(targetTy)) targetTy = this.unwrapNewtype(ptrElemType(targetTy));
    if (!isStructId(targetTy)) {
      checkErrorCode(node, CheckError.NotAStruct, 0, targetTy);
      node.resolvedType = TY_ERROR;
      return TY_ERROR;
    }
    let stPtr = this.findStructById(targetTy - TY_STRUCT_BASE);
    if (stPtr == 0) {
      checkErrorCode(node, CheckError.NotAStruct, 0, targetTy);
      node.resolvedType = TY_ERROR;
      return TY_ERROR;
    }
    unsafe { let fPtr = (stPtr as StructInfo).firstField;
    while (fPtr != 0) {
      let f = (fPtr as FieldInfo);
      if (bytesSliceEqual(f.namePtr, f.nameLen, node.namePtr, node.nameLen)) {
        let ownerId = f.ownerStructId if f.ownerStructId >= 0 else (stPtr as StructInfo).id;
        this.checkMemberVisibility(node, f.vis, ownerId);
        let fieldTy = f.nominalTypeId if f.nominalTypeId != 0 else f.typeId;
        if (isNullableType(fieldTy) && isNarrowablePath(node) && this.isNarrowedPath(formatNarrowPath(node))) {
          fieldTy = unwrapNullable(fieldTy);
        }
        node.resolvedIdx = f.offset;
        node.resolvedType = f.typeId;
        if (f.isInline != 0) node.intVal = f.size;
        if ((stPtr as StructInfo).isUnion != 0 && !this.inAssignLhs && !isInUnsafeScope() && !isUnsafeExemptFile(node.fileId)) {
          diagErrorAtFileId(node.fileId, node.line, node.col, "reading untagged union field requires an 'unsafe' block");
        }
        if ((stPtr as StructInfo).isMmio != 0) node.extLen = 1;
        if ((stPtr as StructInfo).isPacked != 0) node.op = node.op | 4;
        return fieldTy;
      }
      fPtr = f.next;
    } }
    if (this.inSymBlock) {
      node.resolvedType = TY_F64;
      return TY_F64;
    }
    checkErrorCode(node, CheckError.UndefinedIdent, 0, 0);
    this.hintSimilarField(node, stPtr);
    node.resolvedType = TY_ERROR;
    return TY_ERROR;
  }

  checkExprIndex(node: AstNode): i32 {
    let k = node.kind;
    let lNode = node.left;
    let rNode = node.right;
    let arrTy = this.unwrapNewtype(this.checkExpr(lNode));
    let idxTy = this.unwrapNewtype(this.checkExpr(rNode));
    if (arrTy == TY_ERROR || idxTy == TY_ERROR) {
      node.resolvedType = TY_ERROR;
      return TY_ERROR;
    }
    if (lNode != null && (arrTy == TY_VOID || arrTy == TY_BOOL)) {
      checkErrorCode(lNode, CheckError.TypeMismatch, TY_USIZE, arrTy);
    }
    if (
      rNode != null &&
      (idxTy == TY_VOID ||
      idxTy == TY_STR ||
      idxTy == TY_BOOL ||
      idxTy == TY_F16 ||
      idxTy == TY_BF16 ||
      idxTy == TY_F32 ||
      idxTy == TY_F64 ||
      isStructId(idxTy) ||
      isTypedPtr(idxTy))
    ) {
      checkErrorCode(rNode, CheckError.TypeMismatch, TY_I32, idxTy);
    }
    // Infer element type from left's typeNode if T* or Slice<T>
    let elemTy = TY_I32;
    if (lNode != null && lNode.kind == NodeKind.Ident) {
      let lp = this.findLocal(lNode.namePtr, lNode.nameLen);
      if (lp != 0) {
        unsafe { let lt = this.unwrapNewtype((lp as LocalInfo).typeId);
        if (lt == TY_U8) elemTy = TY_U8;
        else if (lt == TY_F64) elemTy = TY_F64; }
      }
    }
    if (arrTy == TY_STR) elemTy = TY_U8;
    else if (arrTy == TY_F64) elemTy = TY_F64;
    else if (isFamType(arrTy)) {
      elemTy = famElemType(arrTy);
      let physElemFam = this.unwrapPhysicalType(elemTy);
      let elemSzFam = this.inlineTypeSize(physElemFam);
      node.resolvedIdx = elemSzFam;
      if (isArrayType(physElemFam)) node.intVal = elemSzFam;
      else if (!isNullableType(elemTy) && isStructId(physElemFam)) {
        let fstFamPtr = this.findStructById(physElemFam - TY_STRUCT_BASE);
        if (fstFamPtr != 0) {
          unsafe { if ((fstFamPtr as StructInfo).isValue != 0) node.intVal = elemSzFam; }
        }
      }
      node.resolvedType = physElemFam;
      return elemTy;
    } else if (isArrayType(arrTy)) {
      elemTy = arrayElemType(arrTy);
      if (node.op != 4 && this.writeEmitMeta && arrayLen(arrTy) > 0) {
        node.op = 1;
        node.extLen = arrayLen(arrTy);
      }
      let physElem = this.unwrapPhysicalType(elemTy);
      if (isArrayType(physElem)) {
        let elemSize = this.inlineTypeSize(physElem);
        node.resolvedIdx = elemSize;
        node.intVal = elemSize;
        node.resolvedType = physElem;
        return elemTy;
      }
      if (!isNullableType(elemTy) && isStructId(physElem)) {
        let estPtr = this.findStructById(physElem - TY_STRUCT_BASE);
        if (estPtr != 0) {
          unsafe { let est = estPtr as StructInfo;
          if (est.isValue != 0 && est.size > 0) {
            node.resolvedIdx = est.size;
            node.intVal = est.size;
            node.resolvedType = physElem;
            return elemTy;
          } }
        }
      }
      node.resolvedIdx = typeByteSize(this.unwrapNewtype(elemTy));
      node.resolvedType = physElem;
      return elemTy;
    } else if (isStructId(arrTy)) {
      let arrStPtr = this.findStructById(arrTy - TY_STRUCT_BASE);
      if (arrStPtr != 0) {
        unsafe { let arrSt = (arrStPtr as StructInfo);
        if (arrSt.firstField != 0) {
          let f0 = (arrSt.firstField as FieldInfo);
          if (f0.offset == 0 && bytesSliceEqual(f0.namePtr, f0.nameLen, "data" as usize, 4) && isPtrType(f0.typeId)) {
            let fCur = f0.next;
            while (fCur != 0) {
              let f2 = (fCur as FieldInfo);
              if (
                f2.offset == 4 &&
                bytesSliceEqual(f2.namePtr, f2.nameLen, "len" as usize, 3) &&
                (f2.typeId == TY_I32 || f2.typeId == TY_USIZE || f2.typeId == TY_U32)
              ) {
                if (node.op != 4 && this.writeEmitMeta) {
                  node.op = 1;
                  node.extLen = 0;
                }
                break;
              }
              fCur = f2.next;
            }
            if (this.writeEmitMeta) {
              let mem = newNode(NodeKind.Member, node.line, node.col);
              mem.left = node.left;
              mem.namePtr = f0.namePtr;
              mem.nameLen = f0.nameLen;
              mem.resolvedIdx = f0.offset;
              mem.resolvedType = this.unwrapPhysicalType(f0.typeId);
              node.left = mem;
            }
            elemTy = ptrElemType(f0.typeId);
            let physElem = this.unwrapPhysicalType(elemTy);
            if (!isNullableType(elemTy) && isArrayType(physElem)) {
              let elemSize = this.inlineTypeSize(physElem);
              node.resolvedIdx = elemSize;
              node.intVal = elemSize;
              node.resolvedType = physElem;
              return elemTy;
            }
            if (!isNullableType(elemTy) && isStructId(physElem)) {
              let estPtr = this.findStructById(physElem - TY_STRUCT_BASE);
              if (estPtr != 0) {
                let est = estPtr as StructInfo;
                if (est.isValue != 0 && est.size > 0) {
                  node.resolvedIdx = est.size;
                  node.intVal = est.size;
                  node.resolvedType = physElem;
                  return elemTy;
                }
              }
            }
            node.resolvedIdx = typeByteSize(this.unwrapNewtype(elemTy));
            node.resolvedType = physElem;
            return elemTy;
          }
        }
        node.resolvedIdx = arrSt.size; }
      } else {
        node.resolvedIdx = 4;
      }
      node.resolvedType = arrTy;
      return arrTy;
    } else if (isPtrType(arrTy)) {
      if (
        isTypedPtr(arrTy) &&
        node != gAddrOfIndexNode &&
        node.isIndexUser() &&
        !isInUnsafeScope() &&
        !isUnsafeExemptFile(node.fileId) &&
        !(lNode != null && lNode.kind == NodeKind.Cast && !lNode.isCastUser())
      ) {
        let provenSafeIdx: bool = false;
        let idxNode = node.right;
        if (lNode != null && lNode.kind == NodeKind.Ident && idxNode != null && idxNode.kind == NodeKind.Int) {
          let lpIdx = this.findLocal(lNode.namePtr, lNode.nameLen);
          if (lpIdx != 0) {
            unsafe {
              let li = lpIdx as LocalInfo;
              if (li.isMutated == 0 && li.knownElemCount > 0) {
                let iv = idxNode.intVal;
                if (iv >= 0 && iv < li.knownElemCount) {
                  provenSafeIdx = true;
                } else {
                  provenSafeIdx = true;
                  diagErrorAtFileId(
                    node.fileId,
                    node.line,
                    node.col,
                    String.fromCString("pointer index out of bounds for statically known allocation" as usize)
                  );
                }
              }
            }
          }
        }
        if (!provenSafeIdx) {
          diagErrorAtFileId(
            node.fileId,
            node.line,
            node.col,
            String.fromCString("raw pointer indexing requires an 'unsafe' block or 'unsafe function'" as usize)
          );
        }
      }
      if (
        node.op != 4 &&
        this.writeEmitMeta &&
        lNode != null &&
        lNode.kind == NodeKind.Member &&
        lNode.resolvedIdx == 0 &&
        lNode.nameLen == 4 &&
        bytesSliceEqual(lNode.namePtr, 4, "data" as usize, 4) &&
        lNode.left != null
      ) {
        let objTy = this.unwrapNewtype(lNode.left.resolvedType);
        if (isTypedPtr(objTy)) objTy = this.unwrapNewtype(ptrElemType(objTy));
        if (isStructId(objTy)) {
          let objStPtr = this.findStructById(objTy - TY_STRUCT_BASE);
          if (objStPtr != 0) {
            unsafe { let objSt = (objStPtr as StructInfo);
            let fCur = objSt.firstField;
            let hasLen4 = false;
            let hasCap8 = false;
            while (fCur != 0) {
              let f2 = (fCur as FieldInfo);
              if (
                f2.offset == 4 &&
                bytesSliceEqual(f2.namePtr, f2.nameLen, "len" as usize, 3) &&
                (f2.typeId == TY_I32 || f2.typeId == TY_USIZE || f2.typeId == TY_U32)
              ) {
                hasLen4 = true;
              } else if (
                f2.offset == 8 &&
                bytesSliceEqual(f2.namePtr, f2.nameLen, "cap" as usize, 3) &&
                (f2.typeId == TY_I32 || f2.typeId == TY_USIZE || f2.typeId == TY_U32)
              ) {
                hasCap8 = true;
              }
              fCur = f2.next;
            }
            if (hasCap8) {
              node.op = 1;
              node.extLen = -8;
            } else if (hasLen4) {
              node.op = 1;
              node.extLen = -4;
            } }
          }
        }
      }
      elemTy = ptrElemType(arrTy);
      let physElem = this.unwrapPhysicalType(elemTy);
      if (!isNullableType(elemTy) && isArrayType(physElem)) {
        let elemSize = this.inlineTypeSize(physElem);
        node.resolvedIdx = elemSize;
        node.intVal = elemSize;
        node.resolvedType = physElem;
        return elemTy;
      }
      if (!isNullableType(elemTy) && isStructId(physElem)) {
        let estPtr = this.findStructById(physElem - TY_STRUCT_BASE);
        if (estPtr != 0) {
          unsafe { let est = estPtr as StructInfo;
          if (est.isValue != 0 && est.size > 0) {
            node.resolvedIdx = est.size;
            node.intVal = est.size;
            node.resolvedType = physElem;
            return elemTy;
          } }
        }
      }
    }
    node.resolvedIdx = typeByteSize(this.unwrapNewtype(elemTy));
    node.resolvedType = this.unwrapPhysicalType(elemTy);
    return elemTy;
  }

  checkExprRecordLit(node: AstNode): i32 {
    let k = node.kind;
    let stPtr: usize = 0;
    let typeIdent = node.left;
    if (typeIdent != null) {
      stPtr = this.findStruct(typeIdent.namePtr, typeIdent.nameLen);
      if (stPtr == 0) {
        checkError(typeIdent);
        return TY_I32;
      }
      unsafe { let st = (stPtr as StructInfo);
      // Expand ...spread items into NodeKind.Prop(field, base.field) for non-overridden fields
      let spPrev: AstNode? = null;
      let spCur = node.firstChild;
      while (spCur != null) {
        let spNext = spCur.next;
        let spL = spCur.left;
        if (spCur.kind == NodeKind.Spread && spL != null) {
          let baseTy = this.checkExpr(spL);
          if (isStructId(baseTy)) {
            let bStPtr = this.findStructById(baseTy - TY_STRUCT_BASE);
            if (bStPtr != 0) {
              let bfPtr = (bStPtr as StructInfo).firstField;
              while (bfPtr != 0) {
                let bf = (bfPtr as FieldInfo);
                // Check if already present
                let exists = false;
                let chkP = node.firstChild;
                while (chkP != null) {
                  if (chkP.kind == NodeKind.Prop && bytesSliceEqual(chkP.namePtr, chkP.nameLen, bf.namePtr, bf.nameLen)) {
                    exists = true;
                    break;
                  }
                  chkP = chkP.next;
                }
                if (!exists) {
                  let nn = newNode(NodeKind.Prop, spCur.line, spCur.col);
                  nn.namePtr = bf.namePtr;
                  nn.nameLen = bf.nameLen;
                  let memN = newNode(NodeKind.Member, spCur.line, spCur.col);
                  memN.left = spL;
                  memN.namePtr = bf.namePtr;
                  memN.nameLen = bf.nameLen;
                  nn.right = memN;
                  appendChild(node, nn);
                }
                bfPtr = bf.next;
              }
            }
          }
          if (spPrev == null) node.firstChild = spNext;
          else spPrev.next = spNext;
        } else {
          spPrev = spCur;
        }
        spCur = spNext;
      }
      // Deep-merge entity/metaclass defaults underneath literal overrides (skip for untagged unions)
      let stNode = st.nodePtr;
      if (st.isUnion != 0) {
        let initFieldCount = 0;
        let up = node.firstChild;
        while (up != null) {
          if (up.kind == NodeKind.Prop) initFieldCount += 1;
          up = up.next;
        }
        if (initFieldCount > 1) {
          diagErrorAtFileId(node.fileId, node.line, node.col, "untagged union literal may initialize at most one field");
        }
      } else if (stNode != null) {
        deepMergeProps(node, stNode);
      }
      let prop = node.firstChild;
      while (prop != null) {
        if (prop.kind == NodeKind.Prop) {
          let fPtr = st.firstField;
          let matchedField: usize = 0;
          while (fPtr != 0) {
            let f = (fPtr as FieldInfo);
            if (bytesSliceEqual(f.namePtr, f.nameLen, prop.namePtr, prop.nameLen)) {
              matchedField = fPtr;
              prop.resolvedIdx = f.offset;
              prop.resolvedType = f.typeId;
              if (f.isInline != 0) prop.intVal = f.size;
              if (st.isPacked != 0) prop.op = prop.op | 4;
              this.checkMemberVisibility(prop, f.vis, f.ownerStructId);
              break;
            }
            fPtr = f.next;
          }
          if (matchedField == 0) {
            checkErrorCode(prop, CheckError.UnknownField, 0, 0);
            this.hintSimilarField(prop, stPtr);
          }
          let pr = prop.right;
          if (pr != null) {
            let valTy = this.checkExpr(pr);
            if (matchedField != 0) {
              let mf = (matchedField as FieldInfo);
              let expectedTy = mf.nominalTypeId if mf.nominalTypeId != 0 else mf.typeId;
              if (expectedTy != TY_ERROR && valTy != TY_ERROR && !this.isCompatibleWithExpr(expectedTy, valTy, pr)) {
                checkErrorCode(pr, CheckError.TypeMismatch, expectedTy, valTy);
              } else {
                let uExp = this.unwrapNewtype(expectedTy);
                if ((uExp == TY_I64 || uExp == TY_U64 || isInt128Type(uExp)) && pr.kind == NodeKind.Int) {
                  pr.resolvedType = this.unwrapPhysicalType(uExp);
                } else if ((uExp == TY_F32 || isHalfFloatType(uExp)) && isFloatLiteralExpr(pr)) {
                  coerceFloatLiteralToType(pr, uExp);
                }
                prop.right = this.checkRefinementValue(expectedTy, valTy, pr, true);
              }
            }
          }
        }
        prop = prop.next;
      }
      // Definite field initialization check for non-nullable reference/fn/str fields lacking defaults
      let isSynthetic =
        (st.nameLen >= 2 && (st.namePtr as u8*)[0] == ('_' as u8) && (st.namePtr as u8*)[1] == ('_' as u8)) ||
        (st.nameLen >= 8 && bytesSliceEqual(st.namePtr + ((st.nameLen - 8) as usize), 8, "__Future" as usize, 8));
      if (!this.inSymBlock && !isSynthetic && node.intVal == 0) {
        let isTaggedEnum = isTaggedEnumStructInfo(st);
        let activeTag = -1;
        if (isTaggedEnum) {
          let tp = node.firstChild;
          while (tp != null) {
            let tpr = tp.right;
            if (tp.kind == NodeKind.Prop && tpr != null) {
              if (bytesSliceEqual(tp.namePtr, tp.nameLen, "tag" as usize, 3) && tpr.kind == NodeKind.Int) {
                activeTag = tpr.intVal;
                break;
              }
              let pt = parseVariantFieldTagCheck(tp.namePtr, tp.nameLen);
              if (pt >= 0 && activeTag < 0) {
                activeTag = pt;
              }
            }
            tp = tp.next;
          }
        }
        let cfPtr = 0 as usize if st.isUnion != 0 else st.firstField;
        while (cfPtr != 0) {
          let cf = (cfPtr as FieldInfo);
          if (isTaggedEnum) {
            let fTag = parseVariantFieldTagCheck(cf.namePtr, cf.nameLen);
            if (fTag >= 0 && (activeTag < 0 || fTag != activeTag)) {
              cfPtr = cf.next;
              continue;
            }
          }
          let fNom = cf.nominalTypeId if cf.nominalTypeId != 0 else cf.typeId;
          let uF = this.unwrapNewtype(fNom);
          let reqInit = false;
          if (!isNullableType(fNom) && !isNullableType(uF)) {
            if (uF == TY_STR || isFnType(uF)) {
              reqInit = true;
            } else if (isStructId(uF)) {
              let fstPtr = this.findStructById(uF - TY_STRUCT_BASE);
              if (fstPtr != 0 && (fstPtr as StructInfo).isValue == 0) {
                reqInit = true;
              }
            }
          }
          if (reqInit) {
            let hasVal = false;
            let cp = node.firstChild;
            while (cp != null) {
              if (cp.kind == NodeKind.Prop && cp.right != null && bytesSliceEqual(cp.namePtr, cp.nameLen, cf.namePtr, cf.nameLen)) {
                hasVal = true;
                break;
              }
              cp = cp.next;
            }
            if (!hasVal) {
              let msg = new ByteBuffer(96);
              msg.writeString("missing initializer for non-nullable field '" as u8*);
              msg.writeBytes(cf.namePtr as u8*, cf.nameLen as isize);
              msg.writeString("'" as u8*);
              diagErrorAtFileId(node.fileId, node.line, node.col, msg.toView());
            }
          }
          cfPtr = cf.next;
        }
      }
      node.resolvedIdx = (st.size + 7) & ~7;
      node.resolvedType = TY_STRUCT_BASE + st.id;
      if (st.isValue != 0 && node.op == 0) node.op = 1; }
      return node.resolvedType;
    } else {
      // Anonymous JSONiq record `{ a: 1, b: 2.0 }`
      let newStPtr = alloc(sizeof(StructInfo));
      unsafe { let st = (newStPtr as StructInfo);
      st.id = this.structCount;
      this.structCount += 1;
      st.baseStructId = -1;
      st.nodePtr = node;
      let offset = 0;
      let lastField: usize = 0;
      let prop = node.firstChild;
      while (prop != null) {
        if (prop.kind == NodeKind.Prop) {
          let pr = prop.right;
          let fTy = this.checkExpr(pr) if pr != null else TY_I32;
          let ptn = prop.typeNode;
          if (ptn != null) fTy = this.resolveTypeNode(ptn);
          let fSize = typeByteSize(this.unwrapNewtype(fTy));
          if (fSize > 1) offset = (offset + fSize - 1) & ~(fSize - 1);
          let physFTy = this.unwrapPhysicalType(fTy);
          prop.resolvedIdx = offset;
          prop.resolvedType = physFTy;

          let fInfoPtr = alloc(sizeof(FieldInfo));
          let fInfo = (fInfoPtr as FieldInfo);
          fInfo.namePtr = prop.namePtr;
          fInfo.nameLen = prop.nameLen;
          fInfo.typeId = physFTy;
          fInfo.nominalTypeId = fTy;
          fInfo.offset = offset;
          fInfo.size = fSize;
          if (lastField == 0) st.firstField = fInfoPtr;
          else (lastField as FieldInfo).next = fInfoPtr;
          lastField = fInfoPtr;
          offset += fSize;
        }
        prop = prop.next;
      }
      st.size = (offset + 7) & ~7;
      st.next = this.firstStruct;
      this.firstStruct = newStPtr;
      node.resolvedIdx = st.size;
      node.resolvedType = TY_STRUCT_BASE + st.id; }
      return node.resolvedType;
    }
  }

  tryResolveTypeExpr(arg: AstNode?): i32 {
    if (arg == null) return TY_ERROR;
    let k = arg.kind;
    if (k == NodeKind.TypeNamed) {
      return this.resolveTypeNode(arg);
    }
    if (k == NodeKind.Ident) {
      if (this.findLocal(arg.namePtr, arg.nameLen) != 0 || this.findGlobal(arg.namePtr, arg.nameLen) != 0) {
        return TY_ERROR;
      }
      let stPtr = this.findStruct(arg.namePtr, arg.nameLen);
      unsafe { if (stPtr != 0) return TY_STRUCT_BASE + (stPtr as StructInfo).id; }
      let ntPtr = this.findNewtype(arg.namePtr, arg.nameLen);
      unsafe { if (ntPtr != 0) return TY_NEWTYPE_BASE + (ntPtr as NewtypeInfo).id; }
      if (bytesSliceEqual(arg.namePtr, arg.nameLen, "f64" as usize, 3)) return TY_F64;
      if (bytesSliceEqual(arg.namePtr, arg.nameLen, "i128" as usize, 4)) return TY_I128;
      if (bytesSliceEqual(arg.namePtr, arg.nameLen, "u128" as usize, 4)) return TY_U128;
      if (bytesSliceEqual(arg.namePtr, arg.nameLen, "i64" as usize, 3)) return TY_I64;
      if (bytesSliceEqual(arg.namePtr, arg.nameLen, "u64" as usize, 3)) return TY_U64;
      if (bytesSliceEqual(arg.namePtr, arg.nameLen, "i32" as usize, 3)) return TY_I32;
      if (bytesSliceEqual(arg.namePtr, arg.nameLen, "u32" as usize, 3)) return TY_U32;
      if (bytesSliceEqual(arg.namePtr, arg.nameLen, "f16" as usize, 3)) return TY_F16;
      if (bytesSliceEqual(arg.namePtr, arg.nameLen, "bf16" as usize, 4)) return TY_BF16;
      if (bytesSliceEqual(arg.namePtr, arg.nameLen, "f32" as usize, 3)) return TY_F32;
      if (bytesSliceEqual(arg.namePtr, arg.nameLen, "bool" as usize, 4)) return TY_BOOL;
      if (bytesSliceEqual(arg.namePtr, arg.nameLen, "usize" as usize, 5) || bytesSliceEqual(arg.namePtr, arg.nameLen, "isize" as usize, 5)) return TY_USIZE;
      if (bytesSliceEqual(arg.namePtr, arg.nameLen, "i16" as usize, 3)) return TY_I16;
      if (bytesSliceEqual(arg.namePtr, arg.nameLen, "u16" as usize, 3)) return TY_U16;
      if (bytesSliceEqual(arg.namePtr, arg.nameLen, "u8" as usize, 2)) return TY_U8;
      if (bytesSliceEqual(arg.namePtr, arg.nameLen, "i8" as usize, 2)) return TY_I8;
      if (bytesSliceEqual(arg.namePtr, arg.nameLen, "str" as usize, 3)) return TY_STR;
      if (bytesSliceEqual(arg.namePtr, arg.nameLen, "VaList" as usize, 6)) return TY_PTR_U8;
      return TY_ERROR;
    }
    if (k == NodeKind.Index && arg.left != null && arg.right != null && arg.right.kind == NodeKind.Int && arg.right.intVal > 0) {
      let ar = arg.right;
      let elemTy = this.tryResolveTypeExpr(arg.left);
      if (elemTy != TY_ERROR) return internArrayType(elemTy, ar.intVal);
    }
    return TY_ERROR;
  }

  checkExprCall(node: AstNode): i32 {
    let k = node.kind;
    let callee = node.left;
    if (callee == null) {
      checkErrorCode(node, CheckError.UndefinedIdent, 0, 0);
      node.resolvedType = TY_ERROR;
      return TY_ERROR;
    }
    // sizeof(TypeOrExpr)
    let szArg0 = node.firstChild;
    if (
      callee.kind == NodeKind.Ident &&
      bytesSliceEqual(callee.namePtr, callee.nameLen, "sizeof" as usize, 6) &&
      szArg0 != null
    ) {
      let sz = 4;
      if (szArg0.kind == NodeKind.Ident || szArg0.kind == NodeKind.TypeNamed) {
        let stPtr = this.findStruct(szArg0.namePtr, szArg0.nameLen);
        if (stPtr != 0) {
          unsafe { sz = (stPtr as StructInfo).size; }
        } else if (this.findNewtype(szArg0.namePtr, szArg0.nameLen) != 0) {
          unsafe { let nt = ((this.findNewtype(szArg0.namePtr, szArg0.nameLen)) as NewtypeInfo);
          let baseTy = this.unwrapNewtype(TY_NEWTYPE_BASE + nt.id);
          if (isArrayType(baseTy)) {
            sz = this.inlineTypeSize(baseTy);
          } else if (isPtrType(baseTy)) {
            sz = targetPtrSize();
          } else {
            sz = typeByteSize(baseTy);
          } }
        } else if (bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "i128" as usize, 4) || bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "u128" as usize, 4)) {
          sz = 16;
        } else if (bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "f64" as usize, 3) || bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "i64" as usize, 3) || bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "u64" as usize, 3)) {
          sz = 8;
        } else if (bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "i32" as usize, 3) || bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "u32" as usize, 3) || bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "f32" as usize, 3) || bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "bool" as usize, 4)) {
          sz = 4;
        } else if (bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "usize" as usize, 5) || bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "isize" as usize, 5)) {
          sz = targetPtrSize();
        } else if (bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "i16" as usize, 3) || bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "u16" as usize, 3) || bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "f16" as usize, 3) || bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "bf16" as usize, 4)) {
          sz = 2;
        } else if (bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "u8" as usize, 2) || bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "i8" as usize, 2)) {
          sz = 1;
        } else if (szArg0.kind == NodeKind.TypeNamed && (bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "ptr" as usize, 3) || bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "Fn" as usize, 2))) {
          sz = targetPtrSize();
        } else {
          let vTy = this.unwrapNewtype(this.checkExpr(szArg0));
          if (isArrayType(vTy)) {
            sz = this.inlineTypeSize(vTy);
          } else if (isStructId(vTy)) {
            let vSt = this.findStructById(vTy - TY_STRUCT_BASE);
            unsafe { sz = (vSt as StructInfo).size if vSt != 0 else 4; }
          } else if (isPtrType(vTy)) {
            sz = targetPtrSize();
          } else {
            sz = typeByteSize(vTy);
          }
        }
      } else {
        let typeExprTy = this.tryResolveTypeExpr(szArg0);
        let vTy = this.unwrapNewtype(typeExprTy) if typeExprTy != TY_ERROR else this.unwrapNewtype(this.checkExpr(szArg0));
        if (isArrayType(vTy)) {
          sz = this.inlineTypeSize(vTy);
        } else if (isStructId(vTy)) {
          let vSt = this.findStructById(vTy - TY_STRUCT_BASE);
          unsafe { sz = (vSt as StructInfo).size if vSt != 0 else 4; }
        } else if (isPtrType(vTy)) {
          sz = targetPtrSize();
        } else {
          sz = typeByteSize(vTy);
        }
      }
      node.kind = NodeKind.Int;
      node.intVal = sz;
      node.intVal64 = sz as i64;
      node.left = null;
      node.firstChild = null;
      node.resolvedType = TY_I32;
      return TY_I32;
    }

    // alignof(TypeOrExpr)
    if (
      callee.kind == NodeKind.Ident &&
      bytesSliceEqual(callee.namePtr, callee.nameLen, "alignof" as usize, 7) &&
      szArg0 != null
    ) {
      let al = 4;
      if (szArg0.kind == NodeKind.Ident || szArg0.kind == NodeKind.TypeNamed) {
        let stPtr = this.findStruct(szArg0.namePtr, szArg0.nameLen);
        if (stPtr != 0) {
          unsafe { al = (stPtr as StructInfo).align; }
        } else if (this.findNewtype(szArg0.namePtr, szArg0.nameLen) != 0) {
          unsafe { let nt = ((this.findNewtype(szArg0.namePtr, szArg0.nameLen)) as NewtypeInfo);
          let baseTy = this.unwrapNewtype(TY_NEWTYPE_BASE + nt.id);
          if (isArrayType(baseTy)) {
            al = this.inlineTypeAlign(baseTy);
          } else if (isStructId(baseTy)) {
            let vSt = this.findStructById(baseTy - TY_STRUCT_BASE);
            al = (vSt as StructInfo).align if vSt != 0 else 4;
          } else if (isPtrType(baseTy)) {
            al = targetPtrSize();
          } else {
            al = typeByteSize(baseTy);
          } }
        } else if (bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "i128" as usize, 4) || bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "u128" as usize, 4)) {
          al = 16;
        } else if (bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "f64" as usize, 3) || bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "i64" as usize, 3) || bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "u64" as usize, 3)) {
          al = 8;
        } else if (bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "i32" as usize, 3) || bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "u32" as usize, 3) || bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "f32" as usize, 3) || bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "bool" as usize, 4)) {
          al = 4;
        } else if (bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "usize" as usize, 5) || bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "isize" as usize, 5)) {
          al = targetPtrSize();
        } else if (bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "i16" as usize, 3) || bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "u16" as usize, 3) || bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "f16" as usize, 3) || bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "bf16" as usize, 4)) {
          al = 2;
        } else if (bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "u8" as usize, 2) || bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "i8" as usize, 2)) {
          al = 1;
        } else if (szArg0.kind == NodeKind.TypeNamed && (bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "ptr" as usize, 3) || bytesSliceEqual(szArg0.namePtr, szArg0.nameLen, "Fn" as usize, 2))) {
          al = targetPtrSize();
        } else {
          let vTy = this.unwrapNewtype(this.checkExpr(szArg0));
          if (isArrayType(vTy)) {
            al = this.inlineTypeAlign(vTy);
          } else if (isStructId(vTy)) {
            let vSt = this.findStructById(vTy - TY_STRUCT_BASE);
            unsafe { al = (vSt as StructInfo).align if vSt != 0 else 4; }
          } else if (isPtrType(vTy)) {
            al = targetPtrSize();
          } else {
            al = typeByteSize(vTy);
          }
        }
      } else {
        let typeExprTy = this.tryResolveTypeExpr(szArg0);
        let vTy = this.unwrapNewtype(typeExprTy) if typeExprTy != TY_ERROR else this.unwrapNewtype(this.checkExpr(szArg0));
        if (isArrayType(vTy)) {
          al = this.inlineTypeAlign(vTy);
        } else if (isStructId(vTy)) {
          let vSt = this.findStructById(vTy - TY_STRUCT_BASE);
          unsafe { al = (vSt as StructInfo).align if vSt != 0 else 4; }
        } else if (isPtrType(vTy)) {
          al = targetPtrSize();
        } else {
          al = typeByteSize(vTy);
        }
      }
      if (al <= 0) al = 1;
      node.kind = NodeKind.Int;
      node.intVal = al;
      node.intVal64 = al as i64;
      node.left = null;
      node.firstChild = null;
      node.resolvedType = TY_I32;
      return TY_I32;
    }

    // vaArg(ap, Type) -> BUILTIN_VA_ARG
    if (
      callee.kind == NodeKind.Ident &&
      bytesSliceEqual(callee.namePtr, callee.nameLen, "vaArg" as usize, 5)
    ) {
      let vaArg0 = node.firstChild;
      let vaArg1 = vaArg0?.next;
      if (vaArg0 == null || vaArg1 == null || vaArg1.next != null) {
        let vaCnt = 0;
        let vaScan = vaArg0;
        while (vaScan != null) { vaCnt += 1; vaScan = vaScan.next; }
        checkErrorCode(callee, CheckError.ArityMismatch, 2, vaCnt);
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      this.checkExpr(vaArg0);
      let targetTy = this.tryResolveTypeExpr(vaArg1);
      if (targetTy == TY_ERROR) {
        checkErrorCode(vaArg1, CheckError.UnknownType, 0, 0);
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      node.resolvedIdx = BUILTIN_VA_ARG;
      node.intVal = targetTy;
      node.resolvedType = this.unwrapPhysicalType(targetTy);
      return targetTy;
    }

    // offsetof(StructOrClass, fieldName)
    if (
      callee.kind == NodeKind.Ident &&
      bytesSliceEqual(callee.namePtr, callee.nameLen, "offsetof" as usize, 8)
    ) {
      let offArg0 = node.firstChild;
      let offArg1 = offArg0?.next;
      if (offArg0 == null || offArg1 == null || offArg1.next != null) {
        checkErrorCode(callee, CheckError.ArityMismatch, 0, 0);
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      let stPtr: usize = 0;
      if (offArg0.kind == NodeKind.Ident) {
        stPtr = this.findStruct(offArg0.namePtr, offArg0.nameLen);
        if (stPtr == 0) {
          let ntPtr = this.findNewtype(offArg0.namePtr, offArg0.nameLen);
          if (ntPtr != 0) {
            unsafe { let baseTy = this.unwrapNewtype(TY_NEWTYPE_BASE + (ntPtr as NewtypeInfo).id);
            if (isStructId(baseTy)) stPtr = this.findStructById(baseTy - TY_STRUCT_BASE); }
          }
        }
      }
      if (stPtr == 0) {
        checkErrorCode(offArg0, CheckError.NotAStruct, 0, 0);
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      if (offArg1.kind != NodeKind.Ident) {
        checkErrorCode(offArg1, CheckError.UnknownField, 0, 0);
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      unsafe { let fCur = (stPtr as StructInfo).firstField;
      let foundOff = -1;
      while (fCur != 0) {
        let fi = fCur as FieldInfo;
        if (bytesSliceEqual(fi.namePtr, fi.nameLen, offArg1.namePtr, offArg1.nameLen)) {
          foundOff = fi.offset;
          break;
        }
        fCur = fi.next;
      }
      if (foundOff < 0) {
        checkErrorCode(offArg1, CheckError.UnknownField, 0, 0);
        this.hintSimilarField(offArg1, stPtr);
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      node.kind = NodeKind.Int;
      node.intVal = foundOff;
      node.intVal64 = foundOff as i64; }
      node.left = null;
      node.firstChild = null;
      node.resolvedType = TY_I32;
      return TY_I32;
    }

    // static_assert(cond) / static_assert(cond, "msg")
    if (
      callee.kind == NodeKind.Ident &&
      bytesSliceEqual(callee.namePtr, callee.nameLen, "static_assert" as usize, 13)
    ) {
      let saArg0 = node.firstChild;
      let saArg1 = saArg0?.next;
      if (saArg0 == null || (saArg1 != null && saArg1.next != null)) {
        checkErrorCode(callee, CheckError.ArityMismatch, 0, 0);
        node.resolvedIdx = BUILTIN_STATIC_ASSERT;
        node.resolvedType = TY_VOID;
        return TY_VOID;
      }
      let condTy = this.checkExpr(saArg0);
      if (saArg1 != null) this.checkExpr(saArg1);
      if (condTy != TY_ERROR) {
        this.constEvalOk = false;
        let cv = this.evalConstExpr(saArg0);
        if (!this.constEvalOk) {
          checkErrorCode(saArg0, CheckError.StaticAssertNotConst, 0, 0);
        } else if (cv == (0 as i64)) {
          if (saArg1 != null && saArg1.kind == NodeKind.Str) {
            node.namePtr = saArg1.namePtr;
            node.nameLen = saArg1.nameLen;
          }
          checkErrorCode(node, CheckError.StaticAssertFailed, 0, 0);
        }
      }
      node.resolvedIdx = BUILTIN_STATIC_ASSERT;
      node.resolvedType = TY_VOID;
      return TY_VOID;
    }

    // Special-case threadSpawn(workerFn, stackTop, argPtr) -> -28 before checking arg0 as a local ident
    if (callee.kind == NodeKind.Ident && callee.nameLen == 11 && bytesSliceEqual(callee.namePtr, 6, "thread" as usize, 6) && bytesSliceEqual(callee.namePtr + 6, 5, "Spawn" as usize, 5)) {
      let a0 = node.firstChild;
      if (a0 != null) {
        if (a0.kind == NodeKind.Ident) {
          let targetFn = this.findFunction(a0.namePtr, a0.nameLen);
          if (targetFn == 0) {
            checkError(a0);
          } else {
            unsafe { a0.resolvedIdx = (targetFn as FunctionInfo).wasmIdx; }
            a0.resolvedType = TY_USIZE;
          }
        } else {
          this.checkExpr(a0);
        }
        let restArg = a0.next;
        while (restArg != null) {
          this.checkExpr(restArg);
          restArg = restArg.next;
        }
      }
      node.resolvedIdx = BUILTIN_CALL_INDIRECT;
      node.resolvedType = TY_I32;
      return TY_I32;
    }

    // Special-case fnAddr(fnIdent) -> -76 before checking arg0 as a local ident
    if (callee.kind == NodeKind.Ident && bytesSliceEqual(callee.namePtr, callee.nameLen, "fnAddr" as usize, 6)) {
      let a0 = node.firstChild;
      if (a0 != null) {
        if (a0.kind == NodeKind.Ident) {
          let targetFn = this.findFunction(a0.namePtr, a0.nameLen);
          if (targetFn == 0) {
            checkError(a0);
          } else {
            unsafe { let fnIdx = (targetFn as FunctionInfo).wasmIdx;
            a0.resolvedIdx = fnIdx;
            a0.resolvedType = TY_USIZE;
            node.intVal = fnIdx; }
          }
        } else {
          this.checkExpr(a0);
        }
      }
      node.resolvedIdx = BUILTIN_FN_ADDR;
      node.resolvedType = TY_USIZE;
      return TY_USIZE;
    }

    // Special-case __qty(val, unit) before checking args (avoids emitting unused unit strings in data segment)
    if (callee.kind == NodeKind.Ident && bytesSliceEqual(callee.namePtr, callee.nameLen, "__qty" as usize, 5)) {
      let valNode = node.firstChild;
      let unitNode = valNode?.next;
      if (valNode != null && unitNode != null && unitNode.kind == NodeKind.Str) {
        let numVal: f64 = 0.0;
        if (valNode.kind == NodeKind.Float) {
          numVal = valNode.getFloatVal();
        } else if (valNode.kind == NodeKind.Int) {
          let iv64 = valNode.intVal64 if (valNode.intVal64 as i32) == valNode.intVal else (valNode.intVal as i64);
          numVal = iv64 as f64;
        }
        let dim = parseUnitDim(unitNode.namePtr, unitNode.nameLen);
        if (dim < 0) {
          if (!this.inSymBlock) {
            checkErrorCode(unitNode, CheckError.UnknownType, 0, 0);
          }
          node.resolvedIdx = BUILTIN_SYMBOLIC;
          node.resolvedType = TY_F64;
          return TY_F64;
        }
        let scale = parseUnitScale(unitNode.namePtr, unitNode.nameLen);
        let offset = parseUnitOffset(unitNode.namePtr, unitNode.nameLen);
        let unitTy = makeUnitType(TY_F64, dim);
        if (!this.inSymBlock && this.writeEmitMeta) {
          node.kind = NodeKind.Float;
          node.setFloatVal(numVal * scale + offset);
          node.left = null;
          node.firstChild = null;
          node.resolvedIdx = 0;
          node.resolvedType = TY_F64;
        } else {
          node.resolvedIdx = BUILTIN_SYMBOLIC;
          node.resolvedType = TY_F64;
        }
        return unitTy;
      }
      node.resolvedIdx = BUILTIN_SYMBOLIC;
      node.resolvedType = TY_F64;
      return TY_F64;
    }

    if (!this.writeEmitMeta && !isInUnsafeScope() && !isUnsafeExemptFile(node.fileId)) {
      checkCallBorrowAliasing(node, callee);
    }
    let savedArgTop = this.argTypesTop;
    let arg = node.firstChild;
    while (arg != null) {
      if (arg.kind == NodeKind.Prop && arg.right != null) {
        let propVal = arg.right;
        let aTy = this.checkExpr(propVal);
        this.pushArgType(aTy);
        if (!this.writeEmitMeta && propVal.kind == NodeKind.Ident && borrowIsAffineType(this, aTy)) {
          this.markConsumedExpr(propVal);
        }
      } else {
        let aTy = this.checkExpr(arg);
        this.pushArgType(aTy);
        if (!this.writeEmitMeta && arg.kind == NodeKind.Ident && borrowIsAffineType(this, aTy)) {
          this.markConsumedExpr(arg);
        }
      }
      arg = arg.next;
    }
    // Builtins: load<T>, store<T>, etc.
    if (callee.kind == NodeKind.Ident) {
      let cp = callee.namePtr;
      let cl = callee.nameLen;
      let isFence1Arg = cl == 5 && (this.argTypesTop - savedArgTop) == 1 && bytesSliceEqual(cp, 5, "fence" as usize, 5);
      // Resolve user/module functions before builtins when there is no explicit type arg
      // (preserving 1-arg intrinsic `fence(0)` called by 0-arg `@modelscript/std/sync/atomic.fence()`).
      let fnPtr: usize = 0;
      if (node.extra == null && !isFence1Arg) {
        fnPtr = this.findFunction(cp, cl);
      }
      if (fnPtr == 0) {
        let bRes = this.checkBuiltinCall(node, cp, cl);
        if (bRes != -1) {
          checkUnsafeBuiltinCall(node, node.resolvedIdx);
          if (!this.inSymBlock && node.resolvedIdx < 0) {
            let bid = node.resolvedIdx;
            if (
              bid == -3 || bid == -21 || bid == -22 || bid == -23 ||
              bid == -28 || bid == -30 || bid == -31 ||
              (bid <= -45 && bid >= -51) ||
              bid == -55 || bid == -56 || bid == -61
            ) {
              this.invalidateAllNarrowedPaths();
            }
          }
          this.argTypesTop = savedArgTop;
          return bRes;
        }
        fnPtr = this.findFunction(cp, cl);
      }
      if (fnPtr == 0) {
        this.argTypesTop = savedArgTop;
        if (this.inSymBlock) {
          // Symbolic operators (e.g., der, connect, pre; see @modelscript/std/sym) are valid inside @symbolic blocks
          node.resolvedIdx = BUILTIN_SYMBOLIC;
          node.resolvedType = TY_F64;
          return TY_F64;
        }
        checkErrorCode(callee, CheckError.UndefinedFn, 0, 0);
        let stdFnHint = detectMissingStdImport(callee.nameView(), callee.col);
        if (stdFnHint != null) {
          emitHabitHelp(stdFnHint);
        } else {
          this.hintSimilarFn(callee);
        }
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      unsafe { let fnInfo = (fnPtr as FunctionInfo);
      checkUnsafeFnCall(node, fnInfo);
      // Verify argument count & types
      if (this.reorderNamedCallArgs(node, callee, fnInfo, savedArgTop, false)) {
        this.checkCallArgs(node, callee, fnInfo, savedArgTop, false);
      }
      if (fnInfo.isConsumes != 0 && !this.writeEmitMeta) {
        this.markConsumedExpr(node.firstChild);
      }
      if (!this.inSymBlock) this.invalidateAllNarrowedPaths();
      this.argTypesTop = savedArgTop;
      node.resolvedIdx = fnInfo.wasmIdx;
      let effRetTy = fnInfo.retType;
      if (
        cl > 6 &&
        fnInfo.paramCount == 1 &&
        isNullableType(effRetTy) &&
        bytesSliceEqual(cp + ((cl - 6) as usize), 6, "__vbox" as usize, 6)
      ) {
        effRetTy = unwrapNullable(effRetTy);
      }
      node.resolvedType = this.unwrapPhysicalType(effRetTy);
      return effRetTy; }
    }
    if (callee.kind == NodeKind.Member) {
      let lhs = callee.left;
      if (lhs != null && lhs.kind == NodeKind.Ident) {
        // memory.grow(pages)
        if (
          bytesSliceEqual(lhs.namePtr, lhs.nameLen, "memory" as usize, 6) &&
          bytesSliceEqual(callee.namePtr, callee.nameLen, "grow" as usize, 4)
        ) {
          this.argTypesTop = savedArgTop;
          node.resolvedIdx = BUILTIN_MEM_GROW;
          node.resolvedType = TY_I32;
          return TY_I32;
        }
        // memory.copy(dst, src, len)
        if (
          bytesSliceEqual(lhs.namePtr, lhs.nameLen, "memory" as usize, 6) &&
          bytesSliceEqual(callee.namePtr, callee.nameLen, "copy" as usize, 4)
        ) {
          checkUnsafeBuiltinCall(node, BUILTIN_MEM_COPY);
          if (!this.inSymBlock) this.invalidateAllNarrowedPaths();
          this.argTypesTop = savedArgTop;
          node.resolvedIdx = BUILTIN_MEM_COPY;
          node.resolvedType = TY_VOID;
          return TY_VOID;
        }
        // memory.fill(dst, val, len)
        if (
          bytesSliceEqual(lhs.namePtr, lhs.nameLen, "memory" as usize, 6) &&
          bytesSliceEqual(callee.namePtr, callee.nameLen, "fill" as usize, 4)
        ) {
          checkUnsafeBuiltinCall(node, BUILTIN_MEM_FILL);
          if (!this.inSymBlock) this.invalidateAllNarrowedPaths();
          this.argTypesTop = savedArgTop;
          node.resolvedIdx = BUILTIN_MEM_FILL;
          node.resolvedType = TY_VOID;
          return TY_VOID;
        }
        let fnPtr = findMethodByParts(this, lhs.namePtr, lhs.nameLen, callee.namePtr, callee.nameLen);
        if (fnPtr == 0) {
          let lhsStPtr = this.findStruct(lhs.namePtr, lhs.nameLen);
          if (lhsStPtr != 0) {
            unsafe { let curId = (lhsStPtr as StructInfo).baseStructId;
            let steps = 0;
            while (curId >= 0 && steps < 32) {
              let bStPtr = this.findStructById(curId);
              if (bStPtr == 0) break;
              let bSt = (bStPtr as StructInfo);
              fnPtr = findMethodByParts(this, bSt.namePtr, bSt.nameLen, callee.namePtr, callee.nameLen);
              if (fnPtr != 0) break;
              curId = bSt.baseStructId;
              steps += 1;
            } }
          }
        }
        if (fnPtr != 0) {
          unsafe { let fnInfo = (fnPtr as FunctionInfo);
          checkUnsafeFnCall(node, fnInfo);
          if (this.reorderNamedCallArgs(node, callee, fnInfo, savedArgTop, false)) {
            this.checkCallArgs(node, callee, fnInfo, savedArgTop, false);
          }
          this.checkMemberVisibility(callee, fnInfo.vis, fnInfo.ownerStructId);
          if (fnInfo.isConsumes != 0 && !this.writeEmitMeta) {
            this.markConsumedExpr(node.firstChild);
          }
          if (this.writeEmitMeta) {
            callee.kind = NodeKind.Ident;
            callee.namePtr = fnInfo.namePtr;
            callee.nameLen = fnInfo.nameLen;
            callee.left = null;
          }
          if (!this.inSymBlock) this.invalidateAllNarrowedPaths();
          this.argTypesTop = savedArgTop;
          node.resolvedIdx = fnInfo.wasmIdx;
          node.resolvedType = this.unwrapPhysicalType(fnInfo.retType);
          return fnInfo.retType; }
        }
      }
      // Instance method call: obj.method(...) -> TypeName_method(obj, ...) (structs, classes, and primitives via `extend`)
      let recvTy = this.unwrapNewtype(this.checkExpr(callee.left));
      if (recvTy == TY_ERROR) {
        let cLeft = callee.left;
        if (cLeft != null && cLeft.kind == NodeKind.Ident) {
          let cLogHint = detectConsoleLogHabit(cLeft.nameView(), callee.nameView(), cLeft.col);
          if (cLogHint != null) {
            emitHabitHelp(cLogHint);
          }
        }
        this.argTypesTop = savedArgTop;
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      if (isNullableType(recvTy)) {
        this.argTypesTop = savedArgTop;
        checkErrorCode(node, CheckError.NullableAccess, recvTy, recvTy);
        let cLeft = callee.left;
        let nullRecv = formatNarrowPath(cLeft) if (cLeft != null && isNarrowablePath(cLeft)) else String.new(0, 0);
        emitHabitHelp(detectNullableHabit(nullRecv, callee.nameView(), false, true, node.col, node.getEndCol()));
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      if (isTypedPtr(recvTy)) recvTy = this.unwrapNewtype(ptrElemType(recvTy));
      if (isStructId(recvTy)) {
        let curStId = recvTy - TY_STRUCT_BASE;
        let steps = 0;
        while (curStId >= 0 && steps < 32) {
          let stPtr = this.findStructById(curStId);
          if (stPtr == 0) break;
          unsafe { let st = (stPtr as StructInfo);
          let fnPtr = findMethodByParts(this, st.namePtr, st.nameLen, callee.namePtr, callee.nameLen);
          if (fnPtr != 0) {
            let fnInfo = (fnPtr as FunctionInfo);
            checkUnsafeFnCall(node, fnInfo);
            let hasRecv = hasMethodReceiverParam(fnInfo.nodePtr);
            if (this.reorderNamedCallArgs(node, callee, fnInfo, savedArgTop, hasRecv)) {
              this.checkCallArgs(node, callee, fnInfo, savedArgTop, hasRecv);
            }
            this.checkMemberVisibility(callee, fnInfo.vis, fnInfo.ownerStructId);
            if (fnInfo.isConsumes != 0 && hasRecv && !this.writeEmitMeta) {
              this.markConsumedExpr(callee.left);
            } else if (
              !this.writeEmitMeta &&
              !isInUnsafeScope() &&
              !isUnsafeExemptFile(node.fileId) &&
              hasRecv &&
              isMutatingContainerMethod(callee.namePtr, callee.nameLen) &&
              callee.left != null &&
              callee.left.kind == NodeKind.Ident
            ) {
              let ownLP = this.findLocal(callee.left.namePtr, callee.left.nameLen);
              if (ownLP != 0) borrowOnOwnerMutate((ownLP as LocalInfo).localIdx);
            }
            if (this.writeEmitMeta) {
              if (hasRecv) {
                let recv = callee.left;
                if (recv != null) {
                  recv.next = node.firstChild;
                  node.firstChild = recv;
                }
              }
              callee.kind = NodeKind.Ident;
              callee.namePtr = fnInfo.namePtr;
              callee.nameLen = fnInfo.nameLen;
              callee.left = null;
            }
            if (!this.inSymBlock) this.invalidateAllNarrowedPaths();
            this.argTypesTop = savedArgTop;
            node.resolvedIdx = fnInfo.wasmIdx;
            node.resolvedType = this.unwrapPhysicalType(fnInfo.retType);
            return fnInfo.retType;
          }
          curStId = st.baseStructId; }
          steps += 1;
        }
      } else {
        let recvNamePtr: usize = 0;
        let recvNameLen: i32 = 0;
        if (recvTy == TY_I32) { recvNamePtr = "i32" as usize; recvNameLen = 3; }
        else if (recvTy == TY_I128) { recvNamePtr = "i128" as usize; recvNameLen = 4; }
        else if (recvTy == TY_U128) { recvNamePtr = "u128" as usize; recvNameLen = 4; }
        else if (recvTy == TY_I64) { recvNamePtr = "i64" as usize; recvNameLen = 3; }
        else if (recvTy == TY_U32) { recvNamePtr = "u32" as usize; recvNameLen = 3; }
        else if (recvTy == TY_U64) { recvNamePtr = "u64" as usize; recvNameLen = 3; }
        else if (recvTy == TY_U8) { recvNamePtr = "u8" as usize; recvNameLen = 2; }
        else if (recvTy == TY_USIZE) { recvNamePtr = "usize" as usize; recvNameLen = 5; }
        else if (recvTy == TY_F16) { recvNamePtr = "f16" as usize; recvNameLen = 3; }
        else if (recvTy == TY_BF16) { recvNamePtr = "bf16" as usize; recvNameLen = 4; }
        else if (recvTy == TY_F32) { recvNamePtr = "f32" as usize; recvNameLen = 3; }
        else if (recvTy == TY_F64) { recvNamePtr = "f64" as usize; recvNameLen = 3; }
        else if (recvTy == TY_BOOL) { recvNamePtr = "bool" as usize; recvNameLen = 4; }
        if (recvNamePtr != 0) {
          let fnPtr = findMethodByParts(this, recvNamePtr, recvNameLen, callee.namePtr, callee.nameLen);
          if (fnPtr != 0) {
            unsafe { let fnInfo = (fnPtr as FunctionInfo);
            checkUnsafeFnCall(node, fnInfo);
            let hasRecv = hasMethodReceiverParam(fnInfo.nodePtr);
            if (this.reorderNamedCallArgs(node, callee, fnInfo, savedArgTop, hasRecv)) {
              this.checkCallArgs(node, callee, fnInfo, savedArgTop, hasRecv);
            }
            this.checkMemberVisibility(callee, fnInfo.vis, fnInfo.ownerStructId);
            if (fnInfo.isConsumes != 0 && hasRecv && !this.writeEmitMeta) {
              this.markConsumedExpr(callee.left);
            } else if (
              !this.writeEmitMeta &&
              !isInUnsafeScope() &&
              !isUnsafeExemptFile(node.fileId) &&
              hasRecv &&
              isMutatingContainerMethod(callee.namePtr, callee.nameLen) &&
              callee.left != null &&
              callee.left.kind == NodeKind.Ident
            ) {
              let ownLP = this.findLocal(callee.left.namePtr, callee.left.nameLen);
              if (ownLP != 0) borrowOnOwnerMutate((ownLP as LocalInfo).localIdx);
            }
            if (this.writeEmitMeta) {
              if (hasRecv) {
                let recv = callee.left;
                if (recv != null) {
                  recv.next = node.firstChild;
                  node.firstChild = recv;
                }
              }
              callee.kind = NodeKind.Ident;
              callee.namePtr = fnInfo.namePtr;
              callee.nameLen = fnInfo.nameLen;
              callee.left = null;
            }
            if (!this.inSymBlock) this.invalidateAllNarrowedPaths();
            this.argTypesTop = savedArgTop;
            node.resolvedIdx = fnInfo.wasmIdx;
            node.resolvedType = this.unwrapPhysicalType(fnInfo.retType);
            return fnInfo.retType; }
          }
        }
      }
      this.argTypesTop = savedArgTop;
      if (this.inSymBlock) {
        node.resolvedIdx = BUILTIN_SYMBOLIC;
        node.resolvedType = TY_F64;
        return TY_F64;
      }
      if (recvTy != TY_ERROR) {
        checkErrorCode(callee, CheckError.UndefinedFn, 0, 0);
        this.hintSimilarMethod(callee, recvTy);
      }
      node.resolvedType = TY_ERROR;
      return TY_ERROR;
    }
    this.argTypesTop = savedArgTop;
    if (this.inSymBlock) {
      node.resolvedType = TY_F64;
      return TY_F64;
    }
    checkErrorCode(node, CheckError.UndefinedIdent, 0, 0);
    node.resolvedType = TY_ERROR;
    return TY_ERROR;
  }

  checkExpr(expr: AstNode?): i32 {
    if (expr == null) return TY_VOID;
    let node = expr;

    switch (node.kind) {
      case NodeKind.Int: {
        let maxU32 = ((1 as i64) << (32 as i64)) - (1 as i64);
        let minI32 = (0 as i64) - ((1 as i64) << (31 as i64));
        if ((node.intVal64 as i32) == node.intVal && (node.intVal64 > maxU32 || node.intVal64 < minI32)) {
          node.resolvedType = TY_I64;
          return TY_I64;
        }
        node.resolvedType = TY_I32;
        return TY_I32;
      }
      case NodeKind.Float: {
        node.resolvedType = TY_F64;
        return TY_F64;
      }
      case NodeKind.Bool: {
        node.resolvedType = TY_BOOL;
        return TY_BOOL;
      }
      case NodeKind.Null: {
        node.resolvedType = TY_USIZE;
        return TY_NULL;
      }
      case NodeKind.Str: {
        let offset = 1024 + this.dataLen;
        let sPtr = alloc(sizeof(StringLiteralEntry));
        unsafe { let s = (sPtr as StringLiteralEntry);
        s.ptr = node.namePtr;
        s.len = node.nameLen;
        s.offset = offset; }
        if (this.lastStr == 0) {
          this.firstStr = sPtr;
        } else {
          unsafe { (this.lastStr as StringLiteralEntry).next = sPtr; }
        }
        this.lastStr = sPtr;
        this.dataLen += node.nameLen + 1; // null-terminated
        node.resolvedIdx = offset;
        node.resolvedType = TY_STR;
        return TY_STR;
      }
      case NodeKind.Ident: return this.checkExprIdent(node);
      case NodeKind.Is: return this.checkExprIs(node);
      case NodeKind.Unary: return this.checkExprUnary(node);
      case NodeKind.Binary: return this.checkExprBinary(node);
      case NodeKind.Block: {
        let enteredUnsafe = node.isBlockUnsafe();
        if (enteredUnsafe) enterUnsafeScope();
        let isNonNullAssert = node.op == 3;
        let assertSawNullable = false;
        let assertNonNullErr = false;
        this.scopeDepth += 1;
        let c = node.firstChild;
        let lastTy = TY_VOID;
        while (c != null) {
          let nxt = c.next;
          if (nxt == null) {
            if (isNonNullAssert && assertNonNullErr) {
              lastTy = TY_ERROR;
            } else {
              lastTy = this.checkExpr(c);
            }
          } else {
            this.checkStmt(c);
            if (isNonNullAssert && c.kind == NodeKind.Let && nxt.next == null) {
              let lpAssert = this.findLocal(c.namePtr, c.nameLen);
              if (lpAssert != 0) {
                unsafe { let lTy = (lpAssert as LocalInfo).typeId;
                let uLTy = this.unwrapNewtype(lTy);
                if (uLTy != TY_ERROR && uLTy != TY_NULL) {
                  let isOptStruct = false;
                  if (isStructId(uLTy)) {
                    let stP = this.findStructById(uLTy - TY_STRUCT_BASE);
                    if (stP != 0) {
                      let stInfo = stP as StructInfo;
                      if (stInfo.nameLen > 7 && bytesSliceEqual(stInfo.namePtr, 7, "__Opt__" as usize, 7)) {
                        isOptStruct = true;
                      }
                    }
                  }
                  if (isNullableType(uLTy) || isPtrType(uLTy) || isOptStruct) {
                    assertSawNullable = true;
                  } else {
                    let isAlreadyNarrowed = false;
                    if (node.nameLen > 0) {
                      let origLP = this.findLocal(node.namePtr, node.nameLen);
                      if (origLP != 0) {
                        let origTy = this.findOriginalLocalType((origLP as LocalInfo).localIdx);
                        if (isNullableType(this.unwrapNewtype(origTy))) {
                          isAlreadyNarrowed = true;
                        }
                      }
                    }
                    if (isAlreadyNarrowed) {
                      diagWarnAtFileId(
                        node.fileId,
                        node.line,
                        node.col,
                        "redundant '!' on already non-null value"
                      );
                    } else {
                      diagErrorAtFileId(
                        node.fileId,
                        node.line,
                        node.col,
                        "cannot apply '!' to non-nullable type"
                      );
                      assertNonNullErr = true;
                    }
                  }
                } }
              }
            }
          }
          c = nxt;
        }
        this.popScopeLocals(this.scopeDepth);
        this.scopeDepth -= 1;
        if (enteredUnsafe) exitUnsafeScope();
        if (isNonNullAssert && assertSawNullable && node.nameLen > 0) {
          let hasDot = false;
          unsafe { let nb = node.namePtr as u8*;
          for (let ni = 0; ni < node.nameLen; ni += 1) {
            if ((nb[ni] as i32) == 46) {
              hasDot = true;
              break;
            }
          } }
          if (hasDot) {
            this.pushNarrowedPath(String.new(node.namePtr, node.nameLen as isize));
          } else {
            this.pushNarrowedLocal(node.namePtr, node.nameLen);
          }
        }
        node.resolvedType = lastTy;
        return lastTy;
      }
      case NodeKind.Ternary: return this.checkExprTernary(node);
      case NodeKind.Assign: return this.checkExprAssign(node);
      case NodeKind.Cast: {
        let rawSrcTy = this.checkExpr(node.left);
        let srcTy = this.unwrapPhysicalType(rawSrcTy);
        let ty = this.resolveTypeNode(node.typeNode);
        let dstPhys = this.unwrapPhysicalType(ty);
        let lNode = node.left;
        if (lNode != null && lNode.kind == NodeKind.Int && (dstPhys == TY_I64 || dstPhys == TY_U64 || isInt128Type(dstPhys))) {
          lNode.resolvedType = dstPhys;
          srcTy = dstPhys;
        }
        node.intVal = srcTy;
        node.resolvedType = dstPhys;
        if (node.isCastSafe()) {
          let uSrc = unwrapNullable(rawSrcTy);
          if (!isStructId(ty)) {
            checkErrorCode(node, CheckError.TypeMismatch, ty, rawSrcTy);
          } else if (rawSrcTy != TY_NULL && uSrc != TY_ERROR && !isStructId(uSrc)) {
            checkErrorCode(node, CheckError.TypeMismatch, ty, rawSrcTy);
          } else if (isStructId(uSrc)) {
            let srcClsId = uSrc - TY_STRUCT_BASE;
            let dstClsId = ty - TY_STRUCT_BASE;
            if (!this.isSubclassOf(srcClsId, dstClsId) && !this.isSubclassOf(dstClsId, srcClsId)) {
              checkErrorCode(node, CheckError.TypeMismatch, ty, rawSrcTy);
            }
          }
          return makeNullableType(ty);
        }
        if (rawSrcTy != TY_ERROR && ty != TY_ERROR && rawSrcTy != ty) {
          let uSrc = this.unwrapNewtype(rawSrcTy);
          let uDst = this.unwrapNewtype(ty);
          // Reject casting nullable T? directly to non-nullable T with `as` (allow `T? as usize` for low-level/RC address inspection,
          // and compiler-synthesized closure frame packing casts `!node.isCastUser()` to `u8*`/`i64`).
          let allowSynthNullCast = !node.isCastUser() && (uDst == TY_PTR_U8 || uDst == TY_I64);
          if (isNullableType(uSrc) && !isNullableType(uDst) && uDst != TY_USIZE && !allowSynthNullCast) {
            diagErrorAtFileId(
              node.fileId,
              node.line,
              node.col,
              String.fromCString("cannot cast nullable type to non-nullable type with 'as'; narrow with a null check or use '??'" as usize)
            );
            let nullCastExpr = formatNarrowPath(lNode) if (lNode != null && isNarrowablePath(lNode)) else String.new(0, 0);
            emitHabitHelp(detectNullableHabit(nullCastExpr, String.new(0, 0), true, false, node.col, node.getEndCol()));
          } else if (uSrc == TY_NULL && isStructId(uDst)) {
            checkErrorCode(node, CheckError.TypeMismatch, ty, rawSrcTy);
          } else {
            // Reject nonsensical casts between bool/float and class/struct/ptr/str/fn
            let srcIsRef = isStructId(uSrc) || isTypedPtr(uSrc) || uSrc == TY_STR || isFnType(uSrc);
            let dstIsRef = isStructId(uDst) || isTypedPtr(uDst) || uDst == TY_STR || isFnType(uDst);
            let srcIsBoolOrFloat = uSrc == TY_BOOL || uSrc == TY_F32 || uSrc == TY_F64 || isHalfFloatType(uSrc);
            let dstIsBoolOrFloat = uDst == TY_BOOL || uDst == TY_F32 || uDst == TY_F64 || isHalfFloatType(uDst);
            if ((srcIsBoolOrFloat && dstIsRef) || (dstIsBoolOrFloat && srcIsRef)) {
              checkErrorCode(node, CheckError.TypeMismatch, ty, rawSrcTy);
            } else if ((uSrc == TY_VOID && uDst != TY_VOID) || (uDst == TY_VOID && uSrc != TY_VOID)) {
              checkErrorCode(node, CheckError.TypeMismatch, ty, rawSrcTy);
            } else if (this.inNoUnsafe) {
              let isSafeCStrLit = !node.isCastUser() && uSrc == TY_STR && uDst == TY_PTR_U8 && lNode != null && lNode.kind == NodeKind.Str;
              let isPtrPun =
                !isSafeCStrLit && (
                  isTypedPtr(uDst) ||
                  (isTypedPtr(uSrc) && (isStructId(uDst) || uDst == TY_USIZE)) ||
                  (uSrc == TY_USIZE && isStructId(uDst))
                );
              if (isPtrPun) {
                diagErrorAtFileId(
                  node.fileId,
                  node.line,
                  node.col,
                  String.fromCString("raw pointer punning cast is forbidden under '@effects(no_unsafe)'" as usize)
                );
              }
            } else if (node.isCastUser() && !isInUnsafeScope() && !isUnsafeExemptFile(node.fileId)) {
              let isNullCast = uSrc == TY_NULL || (lNode != null && lNode.kind == NodeKind.Int && lNode.intVal == 0 && lNode.intVal64 == (0 as i64));
              let isSafeStrToU8 = uSrc == TY_STR && uDst == TY_PTR_U8;
              let isUnsafePtrCast =
                (isTypedPtr(uDst) && !isNullCast && !isSafeStrToU8 && uSrc != uDst) ||
                (isTypedPtr(uSrc) && isStructId(uDst)) ||
                (uSrc == TY_USIZE && isStructId(uDst) && !isNullCast);
              if (isUnsafePtrCast) {
                diagErrorAtFileId(
                  node.fileId,
                  node.line,
                  node.col,
                  String.fromCString("raw pointer cast requires an 'unsafe' block or 'unsafe function'" as usize)
                );
                emitHabitHelp(detectUnsafeHabit(String.new(0, 0), node.col, node.getEndCol()));
              }
            }
          }
        }
        return ty;
      }
      case NodeKind.Member: return this.checkExprMember(node);
      case NodeKind.Index: return this.checkExprIndex(node);
      case NodeKind.ArrayLit: {
        let cur = node.firstChild;
        let count = 0;
        let elemTy = TY_I32;
        while (cur != null) {
          let t = this.checkExpr(cur);
          if (t != TY_ERROR) {
            if (count == 0 || elemTy == TY_ERROR) elemTy = t;
            else if (!this.isCompatibleType(elemTy, t) && !this.isCompatibleType(t, elemTy)) {
              checkErrorCode(cur, CheckError.TypeMismatch, elemTy, t);
            }
          }
          count += 1;
          cur = cur.next;
        }
        let elemSz = typeByteSize(this.unwrapNewtype(elemTy));
        if (elemSz <= 0) elemSz = 4;
        node.intVal = count;
        node.resolvedIdx = count * elemSz;
        if (count > 0) {
          let arrTy = internArrayType(elemTy, count);
          node.resolvedType = this.unwrapPhysicalType(arrTy);
          return arrTy;
        }
        node.resolvedType = TY_USIZE;
        return TY_USIZE;
      }
      case NodeKind.RecordLit: return this.checkExprRecordLit(node);
      case NodeKind.Call: return this.checkExprCall(node);
      case NodeKind.Await: {
        diagErrorAtFileId(
          node.fileId,
          node.line,
          node.col,
          String.fromCString("'await' can only be used inside an 'async' function" as usize)
        );
        node.resolvedType = TY_ERROR;
        return TY_ERROR;
      }
      default: return TY_VOID;
    }
  }

}

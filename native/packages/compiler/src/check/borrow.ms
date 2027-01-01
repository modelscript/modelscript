// SPDX-License-Identifier: AGPL-3.0-or-later
// Static borrow-exclusivity, overlapping-alias, view/slice provenance, and @linear/@affine checker.
// Stage-0 compatible: zero generics, flat linear-memory tables, no 6-char *Mark locals.
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { AstNode, NodeKind } from "../ir/ast";
import { CheckContext } from "../ir/symbols";
import {
  arrayElemType,
  FieldInfo,
  FunctionInfo,
  isArrayType,
  isNullableType,
  isPtrType,
  isStructId,
  StructInfo,
  TY_STRUCT_BASE,
  TY_USIZE,
} from "../ir/types";
import { TK_AMP, TK_EQ } from "../parse/tokens";
import { diagErrorAtFileId } from "../diag";

const MAX_PATH_SEGS: i32 = 8;
const SEG_ROOT: i32 = 0;
const SEG_FIELD: i32 = 1;
const SEG_CONST_IDX: i32 = 2;
const SEG_DYN_IDX: i32 = 3;

const MAX_TRACKED_VIEWS: i32 = 256;

// Per-function flat table mapping borrowed view/slice locals to their owning container local.
let gViewIdxPtr: usize = 0;
let gOwnerIdxPtr: usize = 0;
let gInvalidPtr: usize = 0;
let gViewCount: i32 = 0;

function ensureViewTables(): void {
  if (gViewIdxPtr != 0) return;
  gViewIdxPtr = alloc((MAX_TRACKED_VIEWS * 4) as usize);
  gOwnerIdxPtr = alloc((MAX_TRACKED_VIEWS * 4) as usize);
  gInvalidPtr = alloc((MAX_TRACKED_VIEWS * 4) as usize);
}

export function borrowResetFn(): void {
  gViewCount = 0;
}

export function borrowRecordView(viewLocalIdx: i32, ownerLocalIdx: i32): void {
  if (viewLocalIdx < 0 || ownerLocalIdx < 0) return;
  ensureViewTables();
  unsafe { let vArr = gViewIdxPtr as i32*;
  let oArr = gOwnerIdxPtr as i32*;
  let invArr = gInvalidPtr as i32*;
  let i = 0;
  while (i < gViewCount) {
    if (vArr[i] == viewLocalIdx) {
      oArr[i] = ownerLocalIdx;
      invArr[i] = 0;
      return;
    }
    i += 1;
  }
  if (gViewCount < MAX_TRACKED_VIEWS) {
    vArr[gViewCount] = viewLocalIdx;
    oArr[gViewCount] = ownerLocalIdx;
    invArr[gViewCount] = 0;
    gViewCount += 1;
  } }
}

export function borrowClearView(viewLocalIdx: i32): void {
  if (viewLocalIdx < 0 || gViewCount <= 0) return;
  unsafe { let vArr = gViewIdxPtr as i32*;
  let invArr = gInvalidPtr as i32*;
  let i = 0;
  while (i < gViewCount) {
    if (vArr[i] == viewLocalIdx) {
      invArr[i] = 0;
    }
    i += 1;
  } }
}

export function borrowOnOwnerMutate(ownerLocalIdx: i32): void {
  if (ownerLocalIdx < 0 || gViewCount <= 0) return;
  unsafe { let oArr = gOwnerIdxPtr as i32*;
  let invArr = gInvalidPtr as i32*;
  let i = 0;
  while (i < gViewCount) {
    if (oArr[i] == ownerLocalIdx) {
      invArr[i] = 1;
    }
    i += 1;
  } }
}

export function borrowViewCount(): i32 {
  return gViewCount;
}

export function borrowSaveInvalidated(dst: i32*, count: i32): void {
  if (count <= 0 || gInvalidPtr == 0) return;
  unsafe { let invArr = gInvalidPtr as i32*;
  let i = 0;
  while (i < count && i < gViewCount) {
    dst[i] = invArr[i];
    i += 1;
  } }
}

export function borrowRestoreInvalidated(src: i32*, count: i32): void {
  if (count <= 0 || gInvalidPtr == 0) return;
  unsafe { let invArr = gInvalidPtr as i32*;
  let i = 0;
  while (i < count && i < gViewCount) {
    invArr[i] = src[i];
    i += 1;
  } }
}

export function borrowMergeInvalidated(other: i32*, count: i32): void {
  if (count <= 0 || gInvalidPtr == 0) return;
  unsafe { let invArr = gInvalidPtr as i32*;
  let i = 0;
  while (i < count && i < gViewCount) {
    if (other[i] != 0) invArr[i] = 1;
    i += 1;
  } }
}

export function borrowCheckViewUse(node: AstNode, localIdx: i32): void {
  if (localIdx < 0 || gViewCount <= 0) return;
  unsafe { let vArr = gViewIdxPtr as i32*;
  let invArr = gInvalidPtr as i32*;
  let i = 0;
  while (i < gViewCount) {
    if (vArr[i] == localIdx && invArr[i] != 0) {
      let msg = new ByteBuffer(96);
      msg.writeString("cannot use borrowed view '" as u8*);
      if (node.namePtr != 0 && node.nameLen > 0) {
        msg.writeBytes(node.namePtr as u8*, node.nameLen as isize);
      }
      msg.writeString("' after owner was mutated" as u8*);
      diagErrorAtFileId(node.fileId, node.line, node.col, msg.toView());
      return;
    }
    i += 1;
  } }
}

export function isMutatingContainerMethod(namePtr: usize, nameLen: i32): bool {
  if (namePtr == 0 || nameLen <= 0) return false;
  if (nameLen == 4 && bytesSliceEqual(namePtr, 4, "push" as usize, 4)) return true;
  if (nameLen == 3 && bytesSliceEqual(namePtr, 3, "pop" as usize, 3)) return true;
  if (nameLen == 5 && bytesSliceEqual(namePtr, 5, "clear" as usize, 5)) return true;
  if (nameLen == 6 && bytesSliceEqual(namePtr, 6, "resize" as usize, 6)) return true;
  if (nameLen == 5 && bytesSliceEqual(namePtr, 5, "close" as usize, 5)) return true;
  return false;
}

// Checks whether a struct/class type carries `@linear` or `@affine` annotation.
export function borrowIsAffineType(ctx: CheckContext, ty: i32): bool {
  let u = ctx.unwrapNewtype(ty);
  if (!isStructId(u)) return false;
  let stPtr = ctx.findStructById(u - TY_STRUCT_BASE);
  if (stPtr == 0) return false;
  unsafe { let decl = (stPtr as StructInfo).nodePtr;
  if (decl == null) return false;
  let an = decl.extra;
  while (an != null) {
    if (
      an.kind == NodeKind.Annotation &&
      ((an.nameLen == 6 && bytesSliceEqual(an.namePtr, 6, "linear" as usize, 6)) ||
        (an.nameLen == 6 && bytesSliceEqual(an.namePtr, 6, "affine" as usize, 6)))
    ) {
      return true;
    }
    an = an.next;
  } }
  return false;
}

function fillPathRev(node: AstNode?, kinds: i32*, ptrs: usize*, lens: i32*, idxs: i64*, outLen: i32*): bool {
  if (node == null) return false;
  let k = node.kind;
  if (k == NodeKind.Ident) {
    unsafe { if (outLen[0] >= MAX_PATH_SEGS) return false;
    let p = outLen[0];
    kinds[p] = SEG_ROOT;
    ptrs[p] = node.namePtr;
    lens[p] = node.nameLen;
    idxs[p] = 0 as i64;
    outLen[0] = p + 1; }
    return true;
  }
  if (k == NodeKind.Member) {
    if (!fillPathRev(node.left, kinds, ptrs, lens, idxs, outLen)) return false;
    unsafe { if (outLen[0] >= MAX_PATH_SEGS) return false;
    let p = outLen[0];
    kinds[p] = SEG_FIELD;
    ptrs[p] = node.namePtr;
    lens[p] = node.nameLen;
    idxs[p] = 0 as i64;
    outLen[0] = p + 1; }
    return true;
  }
  if (k == NodeKind.Index) {
    if (!fillPathRev(node.left, kinds, ptrs, lens, idxs, outLen)) return false;
    unsafe { if (outLen[0] >= MAX_PATH_SEGS) return false;
    let p = outLen[0];
    let idxExpr = node.right;
    if (idxExpr != null && idxExpr.kind == NodeKind.Int) {
      let iv = idxExpr.intVal64 if (idxExpr.intVal64 as i32) == idxExpr.intVal else (idxExpr.intVal as i64);
      kinds[p] = SEG_CONST_IDX;
      ptrs[p] = 0;
      lens[p] = 0;
      idxs[p] = iv;
    } else {
      kinds[p] = SEG_DYN_IDX;
      ptrs[p] = 0;
      lens[p] = 0;
      idxs[p] = 0 as i64;
    }
    outLen[0] = p + 1; }
    return true;
  }
  return false;
}

function pathsOverlap(
  aKinds: i32*, aPtrs: usize*, aLens: i32*, aIdxs: i64*, aLen: i32,
  bKinds: i32*, bPtrs: usize*, bLens: i32*, bIdxs: i64*, bLen: i32
): bool {
  if (aLen <= 0 || bLen <= 0) return false;
  unsafe { if (aKinds[0] != SEG_ROOT || bKinds[0] != SEG_ROOT) return false;
  if (aLens[0] != bLens[0] || !bytesSliceEqual(aPtrs[0], aLens[0], bPtrs[0], bLens[0])) {
    return false;
  } }
  let minLen = aLen if aLen < bLen else bLen;
  let i = 1;
  while (i < minLen) {
    unsafe { let ak = aKinds[i];
    let bk = bKinds[i];
    if (ak == SEG_FIELD && bk == SEG_FIELD) {
      if (aLens[i] != bLens[i] || !bytesSliceEqual(aPtrs[i], aLens[i], bPtrs[i], bLens[i])) {
        return false;
      }
    } else if (ak == SEG_CONST_IDX && bk == SEG_CONST_IDX) {
      if (aIdxs[i] != bIdxs[i]) {
        return false;
      }
    } }
    // Dynamic index or mismatched segment kinds conservatively overlap at this level.
    i += 1;
  }
  return true;
}

// Rejects calls with overlapping mutable `&path` borrows (or `obj.method(&obj...)`).
// Must be invoked BEFORE `checkExpr` mutates `&x.f` / `&a[i]` nodes into pointer arithmetic.
export function checkCallBorrowAliasing(callNode: AstNode, callee: AstNode?): void {
  let maxSlots = 16;
  let scratchState = scratchMark();
  unsafe { let allKinds = scratchAlloc((maxSlots * MAX_PATH_SEGS * 4) as usize) as i32*;
  let allPtrs = scratchAlloc((maxSlots * MAX_PATH_SEGS * 8) as usize) as usize*;
  let allLens = scratchAlloc((maxSlots * MAX_PATH_SEGS * 4) as usize) as i32*;
  let allIdxs = scratchAlloc((maxSlots * MAX_PATH_SEGS * 8) as usize) as i64*;
  let slotLens = scratchAlloc((maxSlots * 4) as usize) as i32*;
  let slotIsRecv = scratchAlloc((maxSlots * 4) as usize) as i32*;
  let lenBox = scratchAlloc(4) as i32*;
  let slotCount = 0;

  // Include method call receiver `obj` in `obj.method(...)` so `obj.mutMethod(&obj)` is caught.
  if (callee != null && callee.kind == NodeKind.Member && callee.left != null) {
    let recv = callee.left;
    if (recv.kind == NodeKind.Ident || recv.kind == NodeKind.Member || recv.kind == NodeKind.Index) {
      lenBox[0] = 0;
      let base = slotCount * MAX_PATH_SEGS;
      let ok = fillPathRev(
        recv,
        ((allKinds as usize) + ((base * 4) as usize)) as i32*,
        ((allPtrs as usize) + ((base * 8) as usize)) as usize*,
        ((allLens as usize) + ((base * 4) as usize)) as i32*,
        ((allIdxs as usize) + ((base * 8) as usize)) as i64*,
        lenBox
      );
      if (ok && lenBox[0] > 0) {
        slotLens[slotCount] = lenBox[0];
        slotIsRecv[slotCount] = 1;
        slotCount += 1;
      }
    }
  }

  let arg = callNode.firstChild;
  while (arg != null && slotCount < maxSlots) {
    let expr = arg;
    if (expr.kind == NodeKind.Prop && expr.right != null) {
      expr = expr.right;
    }
    if (expr.kind == NodeKind.Unary && expr.op == TK_AMP && expr.left != null) {
      lenBox[0] = 0;
      let base = slotCount * MAX_PATH_SEGS;
      let ok = fillPathRev(
        expr.left,
        ((allKinds as usize) + ((base * 4) as usize)) as i32*,
        ((allPtrs as usize) + ((base * 8) as usize)) as usize*,
        ((allLens as usize) + ((base * 4) as usize)) as i32*,
        ((allIdxs as usize) + ((base * 8) as usize)) as i64*,
        lenBox
      );
      if (ok && lenBox[0] > 0) {
        let len = lenBox[0];
        let j = 0;
        let conflicted = false;
        while (j < slotCount) {
          let jBase = j * MAX_PATH_SEGS;
          if (pathsOverlap(
            ((allKinds as usize) + ((jBase * 4) as usize)) as i32*,
            ((allPtrs as usize) + ((jBase * 8) as usize)) as usize*,
            ((allLens as usize) + ((jBase * 4) as usize)) as i32*,
            ((allIdxs as usize) + ((jBase * 8) as usize)) as i64*,
            slotLens[j],
            ((allKinds as usize) + ((base * 4) as usize)) as i32*,
            ((allPtrs as usize) + ((base * 8) as usize)) as usize*,
            ((allLens as usize) + ((base * 4) as usize)) as i32*,
            ((allIdxs as usize) + ((base * 8) as usize)) as i64*,
            len
          )) {
            let msg = new ByteBuffer(96);
            if (slotIsRecv[j] != 0) {
              msg.writeString("cannot mutably borrow '" as u8*);
              msg.writeBytes(allPtrs[base] as u8*, allLens[base] as isize);
              msg.writeString("' while it is also borrowed as method receiver" as u8*);
            } else {
              msg.writeString("cannot mutably borrow '" as u8*);
              msg.writeBytes(allPtrs[base] as u8*, allLens[base] as isize);
              msg.writeString("' more than once (overlapping mutable borrows)" as u8*);
            }
            diagErrorAtFileId(expr.fileId, expr.line, expr.col, msg.toView());
            conflicted = true;
            break;
          }
          j += 1;
        }
        if (!conflicted) {
          slotLens[slotCount] = len;
          slotIsRecv[slotCount] = 0;
          slotCount += 1;
        }
      }
    }
    arg = arg.next;
  } }

  scratchReset(scratchState);
}

// --- Phase 1: Move-only MustClose structs & auto-pinning (`&this` / `this` address escape) ---

const MAX_BORROW_STRUCT_CACHE: i32 = 4096;
const BORROW_STATE_UNKNOWN: i32 = 0;
const BORROW_STATE_VISITING: i32 = 1;
const BORROW_STATE_NO: i32 = 2;
const BORROW_STATE_YES: i32 = 3;

let gMcCtxPtr: usize = 0;
let gMcStatePtr: usize = 0;
let gMcStateCap: i32 = 0;
let gPinCtxPtr: usize = 0;
let gPinStatePtr: usize = 0;
let gPinStateCap: i32 = 0;

function ensureMcTable(ctx: CheckContext, structCount: i32): void {
  let ctxAddr = ctx as usize;
  let needCap = structCount + 1;
  if (needCap < 64) needCap = 64;
  if (needCap > MAX_BORROW_STRUCT_CACHE) needCap = MAX_BORROW_STRUCT_CACHE;
  if (gMcStatePtr == 0 || needCap > gMcStateCap) {
    gMcStatePtr = alloc((needCap * 4) as usize);
    gMcStateCap = needCap;
    gMcCtxPtr = 0;
  }
  if (gMcCtxPtr != ctxAddr) {
    unsafe { let arr = gMcStatePtr as i32*;
    let i = 0;
    while (i < gMcStateCap) {
      arr[i] = BORROW_STATE_UNKNOWN;
      i += 1;
    } }
    gMcCtxPtr = ctxAddr;
  }
}

function ensurePinTable(ctx: CheckContext, structCount: i32): void {
  let ctxAddr = ctx as usize;
  let needCap = structCount + 1;
  if (needCap < 64) needCap = 64;
  if (needCap > MAX_BORROW_STRUCT_CACHE) needCap = MAX_BORROW_STRUCT_CACHE;
  if (gPinStatePtr == 0 || needCap > gPinStateCap) {
    gPinStatePtr = alloc((needCap * 4) as usize);
    gPinStateCap = needCap;
    gPinCtxPtr = 0;
  }
  if (gPinCtxPtr != ctxAddr) {
    unsafe { let arr = gPinStatePtr as i32*;
    let i = 0;
    while (i < gPinStateCap) {
      arr[i] = BORROW_STATE_UNKNOWN;
      i += 1;
    } }
    gPinCtxPtr = ctxAddr;
  }
}

function declImplementsMustClose(decl: AstNode): bool {
  let tn = decl.typeNode;
  while (tn != null) {
    if (tn.kind == NodeKind.TypeNamed && tn.nameLen == 9 && bytesSliceEqual(tn.namePtr, 9, "MustClose" as usize, 9)) {
      return true;
    }
    tn = tn.next;
  }
  return false;
}

function isMustCloseFieldType(ctx: CheckContext, fTy: i32, fNominal: i32, depth: i32): bool {
  if (depth >= 16) return false;
  if (isNullableType(fNominal) || isNullableType(fTy)) return false;
  let u = ctx.unwrapNewtype(fTy);
  if (isArrayType(u)) {
    let elemTy = arrayElemType(u);
    return isMustCloseFieldType(ctx, elemTy, elemTy, depth + 1);
  }
  if (isStructId(u)) {
    return isMustCloseStructById(ctx, u - TY_STRUCT_BASE, depth + 1);
  }
  return false;
}

function isMustCloseStructById(ctx: CheckContext, structId: i32, depth: i32): bool {
  if (structId < 0 || depth >= 16) return false;
  let stPtr = ctx.findStructById(structId);
  if (stPtr == 0) return false;
  unsafe { let st = stPtr as StructInfo;
  if (st.isValue == 0) return false;
  ensureMcTable(ctx, ctx.structCount);
  if (structId < gMcStateCap) {
    let cached = (gMcStatePtr as i32*)[structId];
    if (cached == BORROW_STATE_YES) return true;
    if (cached == BORROW_STATE_NO || cached == BORROW_STATE_VISITING) return false;
    (gMcStatePtr as i32*)[structId] = BORROW_STATE_VISITING;
  }
  let res = false;
  let decl = st.nodePtr;
  if (decl != null && decl.kind == NodeKind.Struct && declImplementsMustClose(decl)) {
    res = true;
  } else {
    let fPtr = st.firstField;
    while (fPtr != 0) {
      let f = fPtr as FieldInfo;
      if (isMustCloseFieldType(ctx, f.typeId, f.nominalTypeId, depth + 1)) {
        res = true;
        break;
      }
      fPtr = f.next;
    }
  }
  if (structId < gMcStateCap) {
    (gMcStatePtr as i32*)[structId] = BORROW_STATE_YES if res else BORROW_STATE_NO;
  }
  return res; }
}

export function borrowIsMustCloseStructType(ctx: CheckContext, ty: i32): bool {
  let u = ctx.unwrapNewtype(ty);
  if (isNullableType(u)) return false;
  if (!isStructId(u)) return false;
  return isMustCloseStructById(ctx, u - TY_STRUCT_BASE, 0);
}

function isThisIdentNode(n: AstNode?): bool {
  if (n == null || n.kind != NodeKind.Ident) return false;
  if (n.nameLen == 4 && bytesSliceEqual(n.namePtr, 4, "this" as usize, 4)) return true;
  if (n.nameLen == 4 && bytesSliceEqual(n.namePtr, 4, "self" as usize, 4)) return true;
  return false;
}

function isThisOrThisField(n: AstNode?): bool {
  if (n == null) return false;
  if (isThisIdentNode(n)) return true;
  if (n.kind == NodeKind.Member && isThisOrThisField(n.left)) return true;
  return false;
}

function isOwnerMethodCallee(cal: AstNode?, ownerNamePtr: usize, ownerNameLen: i32): bool {
  if (cal == null || ownerNameLen <= 0) return false;
  if (cal.kind == NodeKind.Member && isThisIdentNode(cal.left)) return true;
  if (cal.kind == NodeKind.Ident && cal.nameLen > ownerNameLen + 1) {
    unsafe {
      if (
        (cal.namePtr as u8*)[ownerNameLen] == ('_' as u8) &&
        bytesSliceEqual(cal.namePtr, ownerNameLen, ownerNamePtr, ownerNameLen)
      ) {
        return true;
      }
    }
  }
  return false;
}

function isPointerOrUsizeTypeNode(ty: AstNode?): bool {
  if (ty == null || ty.kind != NodeKind.TypeNamed) return false;
  if (ty.nameLen == 3 && bytesSliceEqual(ty.namePtr, 3, "ptr" as usize, 3)) return true;
  if (ty.nameLen == 6 && bytesSliceEqual(ty.namePtr, 6, "ro_ptr" as usize, 6)) return true;
  if (ty.nameLen == 5 && bytesSliceEqual(ty.namePtr, 5, "usize" as usize, 5)) return true;
  if (ty.nameLen == 5 && bytesSliceEqual(ty.namePtr, 5, "isize" as usize, 5)) return true;
  return false;
}

function exprEscapesThisAddr(expr: AstNode?, ownerNamePtr: usize, ownerNameLen: i32, depth: i32): bool {
  if (expr == null || depth > 64) return false;
  let k = expr.kind;
  // `&this` or `&this.field`
  if (k == NodeKind.Unary && expr.op == TK_AMP && isThisOrThisField(expr.left)) {
    return true;
  }
  // `this as usize` / `this as T*` / `&this.f as usize`
  if (k == NodeKind.Cast && expr.left != null) {
    let inner = expr.left;
    let isAddrCast = isPointerOrUsizeTypeNode(expr.typeNode) || isPtrType(expr.resolvedType) || expr.resolvedType == TY_USIZE;
    if (isAddrCast && (isThisIdentNode(inner) || (inner.kind == NodeKind.Unary && inner.op == TK_AMP && isThisOrThisField(inner.left)))) {
      return true;
    }
    return exprEscapesThisAddr(inner, ownerNamePtr, ownerNameLen, depth + 1);
  }
  // `x = this` / `this.selfPtr = this` / `this.selfPtr = &this`
  if (k == NodeKind.Assign) {
    let rhs = expr.right;
    if (rhs != null) {
      if (isThisIdentNode(rhs)) return true;
      if (exprEscapesThisAddr(rhs, ownerNamePtr, ownerNameLen, depth + 1)) return true;
    }
    return exprEscapesThisAddr(expr.left, ownerNamePtr, ownerNameLen, depth + 1);
  }
  // Passing `this` (or `&this`) to a non-owner function escapes its address.
  if (k == NodeKind.Call) {
    let isOwnerCall = isOwnerMethodCallee(expr.left, ownerNamePtr, ownerNameLen);
    let arg = expr.firstChild;
    let argIdx = 0;
    while (arg != null) {
      if (isThisIdentNode(arg) && !(isOwnerCall && argIdx == 0)) {
        return true;
      }
      if (exprEscapesThisAddr(arg, ownerNamePtr, ownerNameLen, depth + 1)) {
        return true;
      }
      argIdx += 1;
      arg = arg.next;
    }
    return exprEscapesThisAddr(expr.left, ownerNamePtr, ownerNameLen, depth + 1);
  }
  if (k == NodeKind.RecordLit) {
    let p = expr.firstChild;
    while (p != null) {
      if (p.kind == NodeKind.Prop && p.right != null) {
        if (isThisIdentNode(p.right) || exprEscapesThisAddr(p.right, ownerNamePtr, ownerNameLen, depth + 1)) {
          return true;
        }
      }
      p = p.next;
    }
    return false;
  }
  if (exprEscapesThisAddr(expr.left, ownerNamePtr, ownerNameLen, depth + 1)) return true;
  if (exprEscapesThisAddr(expr.right, ownerNamePtr, ownerNameLen, depth + 1)) return true;
  if (exprEscapesThisAddr(expr.extra, ownerNamePtr, ownerNameLen, depth + 1)) return true;
  let ch = expr.firstChild;
  while (ch != null) {
    if (exprEscapesThisAddr(ch, ownerNamePtr, ownerNameLen, depth + 1)) return true;
    ch = ch.next;
  }
  return false;
}

function stmtEscapesThisAddr(stmt: AstNode?, ownerNamePtr: usize, ownerNameLen: i32, depth: i32): bool {
  if (stmt == null || depth > 64) return false;
  let k = stmt.kind;
  if (k == NodeKind.Block) {
    let c = stmt.firstChild;
    while (c != null) {
      if (stmtEscapesThisAddr(c, ownerNamePtr, ownerNameLen, depth + 1)) return true;
      c = c.next;
    }
    return false;
  }
  if (k == NodeKind.Let) {
    let rhs = stmt.right;
    if (rhs != null) {
      if (isThisIdentNode(rhs)) {
        // Ignore compiler-generated RAII temp aliases (`let __raiiN = this;`).
        if (!(stmt.nameLen >= 2 && bytesSliceEqual(stmt.namePtr, 2, "__" as usize, 2))) {
          return true;
        }
      }
      if (exprEscapesThisAddr(rhs, ownerNamePtr, ownerNameLen, depth + 1)) return true;
    }
    return false;
  }
  if (k == NodeKind.ExprStmt || k == NodeKind.Defer || k == NodeKind.Throw) {
    return exprEscapesThisAddr(stmt.left, ownerNamePtr, ownerNameLen, depth + 1);
  }
  if (k == NodeKind.Return) {
    if (stmt.left != null) {
      if (isThisIdentNode(stmt.left)) return true;
      if (exprEscapesThisAddr(stmt.left, ownerNamePtr, ownerNameLen, depth + 1)) return true;
    }
    return false;
  }
  if (k == NodeKind.If) {
    return exprEscapesThisAddr(stmt.left, ownerNamePtr, ownerNameLen, depth + 1) ||
      stmtEscapesThisAddr(stmt.right, ownerNamePtr, ownerNameLen, depth + 1) ||
      stmtEscapesThisAddr(stmt.extra, ownerNamePtr, ownerNameLen, depth + 1);
  }
  if (k == NodeKind.While || k == NodeKind.ForIn) {
    return exprEscapesThisAddr(stmt.left, ownerNamePtr, ownerNameLen, depth + 1) ||
      stmtEscapesThisAddr(stmt.right, ownerNamePtr, ownerNameLen, depth + 1);
  }
  if (k == NodeKind.For) {
    return stmtEscapesThisAddr(stmt.extra, ownerNamePtr, ownerNameLen, depth + 1) ||
      exprEscapesThisAddr(stmt.left, ownerNamePtr, ownerNameLen, depth + 1) ||
      exprEscapesThisAddr(stmt.right, ownerNamePtr, ownerNameLen, depth + 1) ||
      stmtEscapesThisAddr(stmt.firstChild, ownerNamePtr, ownerNameLen, depth + 1);
  }
  if (k == NodeKind.Try) {
    return stmtEscapesThisAddr(stmt.left, ownerNamePtr, ownerNameLen, depth + 1) ||
      stmtEscapesThisAddr(stmt.right, ownerNamePtr, ownerNameLen, depth + 1) ||
      stmtEscapesThisAddr(stmt.extra, ownerNamePtr, ownerNameLen, depth + 1);
  }
  return exprEscapesThisAddr(stmt, ownerNamePtr, ownerNameLen, depth + 1);
}

function isPinnedFieldType(ctx: CheckContext, fTy: i32, fNominal: i32, depth: i32): bool {
  if (depth >= 16) return false;
  if (isNullableType(fNominal) || isNullableType(fTy)) return false;
  let u = ctx.unwrapNewtype(fTy);
  if (isArrayType(u)) {
    let elemTy = arrayElemType(u);
    return isPinnedFieldType(ctx, elemTy, elemTy, depth + 1);
  }
  if (isStructId(u)) {
    return isPinnedStructById(ctx, u - TY_STRUCT_BASE, depth + 1);
  }
  return false;
}

function isPinnedStructById(ctx: CheckContext, structId: i32, depth: i32): bool {
  if (structId < 0 || depth >= 16) return false;
  let stPtr = ctx.findStructById(structId);
  if (stPtr == 0) return false;
  unsafe { let st = stPtr as StructInfo;
  if (st.isValue == 0) return false;
  ensurePinTable(ctx, ctx.structCount);
  if (structId < gPinStateCap) {
    let cached = (gPinStatePtr as i32*)[structId];
    if (cached == BORROW_STATE_YES) return true;
    if (cached == BORROW_STATE_NO || cached == BORROW_STATE_VISITING) return false;
    (gPinStatePtr as i32*)[structId] = BORROW_STATE_VISITING;
  }
  let res = false;
  if (isMustCloseStructById(ctx, structId, 0)) {
    // 1. Scan hoisted constructors/methods registered in `ctx.firstFn`.
    let fnPtr = ctx.firstFn;
    while (fnPtr != 0) {
      let fi = fnPtr as FunctionInfo;
      if (fi.ownerStructId == structId && fi.nodePtr != null && fi.nodePtr.right != null) {
        if (stmtEscapesThisAddr(fi.nodePtr.right, st.namePtr, st.nameLen, 0)) {
          res = true;
          break;
        }
      }
      fnPtr = fi.next;
    }
    // 2. Scan any unhoisted constructors/methods under `st.nodePtr.firstChild`.
    if (!res && st.nodePtr != null) {
      let ch = st.nodePtr.firstChild;
      while (ch != null) {
        if (ch.kind == NodeKind.Fn && ch.right != null) {
          if (stmtEscapesThisAddr(ch.right, st.namePtr, st.nameLen, 0)) {
            res = true;
            break;
          }
        }
        ch = ch.next;
      }
    }
  }
  // 3. Transitive pinning: a struct containing a pinned field is itself pinned.
  if (!res) {
    let fPtr = st.firstField;
    while (fPtr != 0) {
      let f = fPtr as FieldInfo;
      if (isPinnedFieldType(ctx, f.typeId, f.nominalTypeId, depth + 1)) {
        res = true;
        break;
      }
      fPtr = f.next;
    }
  }
  if (structId < gPinStateCap) {
    (gPinStatePtr as i32*)[structId] = BORROW_STATE_YES if res else BORROW_STATE_NO;
  }
  return res; }
}

export function borrowIsPinnedType(ctx: CheckContext, ty: i32): bool {
  let u = ctx.unwrapNewtype(ty);
  if (isNullableType(u)) return false;
  if (!isStructId(u)) return false;
  return isPinnedStructById(ctx, u - TY_STRUCT_BASE, 0);
}

export function borrowCheckPinnedMove(ctx: CheckContext, node: AstNode, ty: i32): bool {
  if (!borrowIsPinnedType(ctx, ty)) return false;
  let u = ctx.unwrapNewtype(ty);
  let stPtr = ctx.findStructById(u - TY_STRUCT_BASE);
  let msg = new ByteBuffer(160);
  msg.writeString("cannot move or copy pinned MustClose struct '" as u8*);
  if (stPtr != 0) {
    unsafe { let st = stPtr as StructInfo;
    if (st.namePtr != 0 && st.nameLen > 0) {
      msg.writeBytes(st.namePtr as u8*, st.nameLen as isize);
    } }
  }
  msg.writeString("': address of 'this' escapes in constructor or method" as u8*);
  diagErrorAtFileId(node.fileId, node.line, node.col, msg.toView());
  return true;
}

export function borrowCheckPinnedReturn(ctx: CheckContext, node: AstNode, ty: i32): bool {
  if (!borrowIsPinnedType(ctx, ty)) return false;
  let u = ctx.unwrapNewtype(ty);
  let stPtr = ctx.findStructById(u - TY_STRUCT_BASE);
  let msg = new ByteBuffer(160);
  msg.writeString("cannot return pinned MustClose struct '" as u8*);
  if (stPtr != 0) {
    unsafe { let st = stPtr as StructInfo;
    if (st.namePtr != 0 && st.nameLen > 0) {
      msg.writeBytes(st.namePtr as u8*, st.nameLen as isize);
    } }
  }
  msg.writeString("' by value: address of 'this' escapes in constructor or method" as u8*);
  diagErrorAtFileId(node.fileId, node.line, node.col, msg.toView());
  return true;
}

class McLocalState {
  namePtr: usize;
  nameLen: i32;
  structId: i32;
  isPinned: bool;
  moved: bool;
  next: McLocalState?;
}

class McLocalSnap {
  entry: McLocalState;
  moved: bool;
  next: McLocalSnap?;
}

function findMcLocal(head: McLocalState?, namePtr: usize, nameLen: i32): McLocalState? {
  let cur = head;
  while (cur != null) {
    if (cur.nameLen == nameLen && bytesSliceEqual(cur.namePtr, nameLen, namePtr, nameLen)) {
      return cur;
    }
    cur = cur.next;
  }
  return null;
}

function saveMcSnap(head: McLocalState?): McLocalSnap? {
  let snap: McLocalSnap? = null;
  let cur = head;
  while (cur != null) {
    snap = McLocalSnap { entry: cur, moved: cur.moved, next: snap };
    cur = cur.next;
  }
  return snap;
}

function restoreMcSnap(snap: McLocalSnap?): void {
  let s = snap;
  while (s != null) {
    s.entry.moved = s.moved;
    s = s.next;
  }
}

function mergeMcSnap(snap: McLocalSnap?): void {
  // Conservative join: a local is moved after a branch if moved on EITHER branch.
  let s = snap;
  while (s != null) {
    if (s.moved) s.entry.moved = true;
    s = s.next;
  }
}

function isCompilerTempName(namePtr: usize, nameLen: i32): bool {
  if (namePtr == 0 || nameLen < 2) return false;
  unsafe { return (namePtr as u8*)[0] == ('_' as u8) && (namePtr as u8*)[1] == ('_' as u8); }
}

function reportMcUseAfterMove(node: AstNode): void {
  let msg = new ByteBuffer(128);
  msg.writeString("cannot use moved MustClose value '" as u8*);
  if (node.namePtr != 0 && node.nameLen > 0) {
    unsafe { msg.writeBytes(node.namePtr as u8*, node.nameLen as isize); }
  }
  msg.writeString("'" as u8*);
  diagErrorAtFileId(node.fileId, node.line, node.col, msg.toView());
}

function isStructMethodCall(ctx: CheckContext, structId: i32, cal: AstNode?): bool {
  if (cal == null) return false;
  let stPtr = ctx.findStructById(structId);
  if (stPtr == 0) return false;
  unsafe { let st = stPtr as StructInfo;
  if (cal.kind == NodeKind.Member) {
    return true;
  }
  if (cal.kind == NodeKind.Ident && cal.nameLen > st.nameLen + 1) {
    if (
      (cal.namePtr as u8*)[st.nameLen] == ('_' as u8) &&
      bytesSliceEqual(cal.namePtr, st.nameLen, st.namePtr, st.nameLen)
    ) {
      return true;
    }
  } }
  return false;
}

class McCheckState {
  locals: McLocalState?;
  ctx: CheckContext;

  constructor(ctx: CheckContext) {
    this.locals = null;
    this.ctx = ctx;
  }
}

function checkMcExpr(expr: AstNode?, st: McCheckState, isMovePos: bool, depth: i32): void {
  if (expr == null || depth > 64) return;
  let k = expr.kind;
  if (k == NodeKind.Lambda) return;
  if (k == NodeKind.Ident) {
    let lc = findMcLocal(st.locals, expr.namePtr, expr.nameLen);
    if (lc != null) {
      if (lc.moved) {
        reportMcUseAfterMove(expr);
      } else if (isMovePos) {
        if (lc.isPinned) {
          borrowCheckPinnedMove(st.ctx, expr, TY_STRUCT_BASE + lc.structId);
        }
        lc.moved = true;
      }
    }
    return;
  }
  if (k == NodeKind.Member) {
    // Field read/method receiver borrows the struct (errors if already moved, does NOT move).
    checkMcExpr(expr.left, st, false, depth + 1);
    return;
  }
  if (k == NodeKind.Unary && expr.op == TK_AMP) {
    // Taking address `&x` borrows `x` in-place (allowed for pinned structs; error if moved).
    checkMcExpr(expr.left, st, false, depth + 1);
    return;
  }
  if (k == NodeKind.Assign && expr.op == TK_EQ) {
    let lhs = expr.left;
    let rhs = expr.right;
    checkMcExpr(rhs, st, true, depth + 1);
    if (lhs != null && lhs.kind == NodeKind.Ident) {
      let lhsLc = findMcLocal(st.locals, lhs.namePtr, lhs.nameLen);
      if (lhsLc != null) {
        lhsLc.moved = false;
        return;
      }
    }
    checkMcExpr(lhs, st, false, depth + 1);
    return;
  }
  if (k == NodeKind.Call) {
    let cal = expr.left;
    if (cal != null && cal.kind == NodeKind.Member) {
      checkMcExpr(cal.left, st, false, depth + 1);
    }
    let arg = expr.firstChild;
    let argIdx = 0;
    while (arg != null) {
      let argVal = arg.right if (arg.kind == NodeKind.Prop && arg.right != null) else arg;
      let moveArg = true;
      if (argVal.kind == NodeKind.Ident) {
        let lc = findMcLocal(st.locals, argVal.namePtr, argVal.nameLen);
        if (lc != null && argIdx == 0 && isStructMethodCall(st.ctx, lc.structId, cal)) {
          moveArg = false;
        }
      }
      checkMcExpr(argVal, st, moveArg, depth + 1);
      argIdx += 1;
      arg = arg.next;
    }
    return;
  }
  if (k == NodeKind.RecordLit) {
    let p = expr.firstChild;
    while (p != null) {
      if (p.kind == NodeKind.Prop && p.right != null) {
        checkMcExpr(p.right, st, true, depth + 1);
      }
      p = p.next;
    }
    return;
  }
  checkMcExpr(expr.left, st, false, depth + 1);
  checkMcExpr(expr.right, st, false, depth + 1);
  checkMcExpr(expr.extra, st, false, depth + 1);
  let ch = expr.firstChild;
  while (ch != null) {
    checkMcExpr(ch, st, false, depth + 1);
    ch = ch.next;
  }
}

function checkMcStmt(stmt: AstNode?, st: McCheckState, depth: i32): void {
  if (stmt == null || depth > 64) return;
  let k = stmt.kind;
  if (k == NodeKind.Lambda || k == NodeKind.Defer) return;
  if (k == NodeKind.Block) {
    let saved = st.locals;
    let c = stmt.firstChild;
    while (c != null) {
      checkMcStmt(c, st, depth + 1);
      c = c.next;
    }
    st.locals = saved;
    return;
  }
  if (k == NodeKind.Let) {
    if (isCompilerTempName(stmt.namePtr, stmt.nameLen)) return;
    let rhs = stmt.right;
    if (rhs != null) {
      checkMcExpr(rhs, st, true, depth + 1);
    }
    let ty = stmt.resolvedType;
    if (isStructId(ty) && borrowIsMustCloseStructType(st.ctx, ty)) {
      let sid = ty - TY_STRUCT_BASE;
      let isPin = isPinnedStructById(st.ctx, sid, 0);
      st.locals = McLocalState {
        namePtr: stmt.namePtr,
        nameLen: stmt.nameLen,
        structId: sid,
        isPinned: isPin,
        moved: false,
        next: st.locals,
      };
    }
    return;
  }
  if (k == NodeKind.ExprStmt) {
    checkMcExpr(stmt.left, st, false, depth + 1);
    return;
  }
  if (k == NodeKind.Return) {
    let rv = stmt.left;
    if (rv != null) {
      let rTy = rv.resolvedType;
      if (isStructId(rTy) && borrowIsPinnedType(st.ctx, rTy)) {
        borrowCheckPinnedReturn(st.ctx, rv, rTy);
      } else {
        checkMcExpr(rv, st, true, depth + 1);
      }
    }
    return;
  }
  if (k == NodeKind.Throw) {
    checkMcExpr(stmt.left, st, false, depth + 1);
    return;
  }
  if (k == NodeKind.If) {
    checkMcExpr(stmt.left, st, false, depth + 1);
    let before = saveMcSnap(st.locals);
    checkMcStmt(stmt.right, st, depth + 1);
    let afterThen = saveMcSnap(st.locals);
    restoreMcSnap(before);
    if (stmt.extra != null) {
      checkMcStmt(stmt.extra, st, depth + 1);
    }
    mergeMcSnap(afterThen);
    return;
  }
  if (k == NodeKind.While || k == NodeKind.ForIn) {
    checkMcExpr(stmt.left, st, false, depth + 1);
    let before = saveMcSnap(st.locals);
    checkMcStmt(stmt.right, st, depth + 1);
    mergeMcSnap(before);
    return;
  }
  if (k == NodeKind.For) {
    checkMcStmt(stmt.extra, st, depth + 1);
    checkMcExpr(stmt.left, st, false, depth + 1);
    let before = saveMcSnap(st.locals);
    checkMcStmt(stmt.firstChild, st, depth + 1);
    checkMcExpr(stmt.right, st, false, depth + 1);
    mergeMcSnap(before);
    return;
  }
  if (k == NodeKind.Try) {
    checkMcStmt(stmt.left, st, depth + 1);
    checkMcStmt(stmt.right, st, depth + 1);
    checkMcStmt(stmt.extra, st, depth + 1);
    return;
  }
}

export function borrowCheckFnMustCloseAndPin(ctx: CheckContext, decl: AstNode): void {
  if (decl.kind != NodeKind.Fn || decl.right == null) return;
  let st = new McCheckState(ctx);
  let p = decl.firstChild;
  while (p != null) {
    if (p.kind == NodeKind.Param && !isCompilerTempName(p.namePtr, p.nameLen)) {
      let pTy = p.resolvedType;
      if (isStructId(pTy) && borrowIsMustCloseStructType(ctx, pTy)) {
        let sid = pTy - TY_STRUCT_BASE;
        st.locals = McLocalState {
          namePtr: p.namePtr,
          nameLen: p.nameLen,
          structId: sid,
          isPinned: isPinnedStructById(ctx, sid, 0),
          moved: false,
          next: st.locals,
        };
      }
    }
    p = p.next;
  }
  checkMcStmt(decl.right, st, 0);
}

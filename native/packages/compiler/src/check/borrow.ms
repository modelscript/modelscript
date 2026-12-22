// SPDX-License-Identifier: AGPL-3.0-or-later
// Static borrow-exclusivity, overlapping-alias, view/slice provenance, and @linear/@affine checker.
// Stage-0 compatible: zero generics, flat linear-memory tables, no 6-char *Mark locals.
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { AstNode, NodeKind } from "../ir/ast";
import { CheckContext } from "../ir/symbols";
import { isStructId, StructInfo, TY_STRUCT_BASE } from "../ir/types";
import { TK_AMP } from "../parse/tokens";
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
@alloc(ManualScratch)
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

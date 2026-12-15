// SPDX-License-Identifier: AGPL-3.0-or-later
// Stage-0 compatible Local GVN / CSE pass over basic blocks/statements.
import { alloc } from "../../stage0/arena";
import {
  AstNode,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_EXPR_STMT,
  NK_FN,
  NK_IDENT,
  NK_INT,
  NK_LET,
  NK_RETURN,
} from "../../stage0/ast";

struct GvnEntry {
  op: i32;
  leftLocal: i32;
  rightLocal: i32;
  rightInt: i32;
  isRightInt: i32;
  dstLocal: i32;
  dstNamePtr: usize;
  dstNameLen: i32;
  dstType: i32;
  next: usize;
}

@unsafe
function invalidateLocal(headPtr: usize, localIdx: i32): void {
  let prev: usize = 0;
  let cur: usize = load<usize>(headPtr);
  while (cur != 0) {
    let e = changetype<GvnEntry>(cur);
    let hit = e.leftLocal == localIdx || (e.isRightInt == 0 && e.rightLocal == localIdx) || e.dstLocal == localIdx;
    if (hit) {
      if (prev == 0) store<usize>(headPtr, e.next);
      else changetype<GvnEntry>(prev).next = e.next;
    } else {
      prev = cur;
    }
    cur = e.next;
  }
}

function findGvn(head: usize, op: i32, leftLocal: i32, rightLocal: i32, rightInt: i32, isRightInt: i32): usize {
  let cur = head;
  while (cur != 0) {
    let e = changetype<GvnEntry>(cur);
    if (
      e.op == op &&
      e.leftLocal == leftLocal &&
      e.isRightInt == isRightInt &&
      (isRightInt != 0 ? e.rightInt == rightInt : e.rightLocal == rightLocal)
    ) {
      return cur;
    }
    cur = e.next;
  }
  return 0;
}

@unsafe
function gvnBlock(blkPtr: usize): void {
  if (blkPtr == 0) return;
  let blk = changetype<AstNode>(blkPtr);
  if (blk.kind != NK_BLOCK) return;

  let headPtr = alloc(8);
  store<usize>(headPtr, 0);

  let cur = blk.firstChild;
  while (cur != 0) {
    let st = changetype<AstNode>(cur);
    if (st.kind == NK_LET && st.right != 0) {
      // Invalidate prior entries using st.resolvedIdx before rewriting or inserting
      invalidateLocal(headPtr, st.resolvedIdx);
      let rhs = changetype<AstNode>(st.right);
      if (rhs.kind == NK_BINARY && rhs.left != 0 && rhs.right != 0) {
        let ln = changetype<AstNode>(rhs.left);
        let rn = changetype<AstNode>(rhs.right);
        if (ln.kind == NK_IDENT && ln.intVal == 0 && ((rn.kind == NK_IDENT && rn.intVal == 0) || rn.kind == NK_INT)) {
          let isInt = rn.kind == NK_INT ? 1 : 0;
          let hit = findGvn(load<usize>(headPtr), rhs.op, ln.resolvedIdx, rn.resolvedIdx, rn.intVal, isInt);
          if (hit != 0) {
            let e = changetype<GvnEntry>(hit);
            rhs.kind = NK_IDENT;
            rhs.namePtr = e.dstNamePtr;
            rhs.nameLen = e.dstNameLen;
            rhs.resolvedIdx = e.dstLocal;
            rhs.resolvedType = e.dstType;
            rhs.intVal = 0;
            rhs.left = 0;
            rhs.right = 0;
          } else {
            let ePtr = alloc(48);
            let e = changetype<GvnEntry>(ePtr);
            e.op = rhs.op;
            e.leftLocal = ln.resolvedIdx;
            e.rightLocal = rn.resolvedIdx;
            e.rightInt = rn.intVal;
            e.isRightInt = isInt;
            e.dstLocal = st.resolvedIdx;
            e.dstNamePtr = st.namePtr;
            e.dstNameLen = st.nameLen;
            e.dstType = st.resolvedType;
            e.next = load<usize>(headPtr);
            store<usize>(headPtr, ePtr);
          }
        }
      }
    } else if (st.kind == NK_EXPR_STMT && st.left != 0) {
      let ex = changetype<AstNode>(st.left);
      if (ex.kind == NK_ASSIGN && ex.left != 0) {
        let lhs = changetype<AstNode>(ex.left);
        if (lhs.kind == NK_IDENT && lhs.intVal == 0) {
          invalidateLocal(headPtr, lhs.resolvedIdx);
        }
      } else {
        store<usize>(headPtr, 0);
      }
    } else if (st.kind != NK_RETURN) {
      store<usize>(headPtr, 0);
    }
    cur = st.next;
  }
}

export function gvnProgram(progPtr: usize): void {
  let prog = changetype<AstNode>(progPtr);
  let cur = prog.firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
    if (d.kind == NK_FN && (d.op & 2) == 0 && d.extLen == 0) {
      gvnBlock(d.right);
    }
    cur = d.next;
  }
}

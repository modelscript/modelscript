// SPDX-License-Identifier: AGPL-3.0-or-later
// Stage-0 compatible single-expression leaf function inlining pass (pre-checker).
import { host_eprint } from "../../stage0/arena";
import {
  AstNode,
  NK_ANNOTATION,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_BOOL,
  NK_CALL,
  NK_CAST,
  NK_EXPR_STMT,
  NK_FLOAT,
  NK_FN,
  NK_IDENT,
  NK_IF,
  NK_INT,
  NK_LET,
  NK_MEMBER,
  NK_RETURN,
  NK_TERNARY,
  NK_UNARY,
  NK_WHILE,
  newNode,
} from "../../stage0/ast";

@unsafe
function inlStrEq(p1: usize, l1: i32, p2: usize, l2: i32): bool {
  if (l1 != l2) return false;
  let i = 0;
  while (i < l1) {
    if (load<u8>(p1 + (i as usize)) != load<u8>(p2 + (i as usize))) return false;
    i += 1;
  }
  return true;
}

const INLINE_NODE_BUDGET: i32 = 24;
const INLINE_ANNOTATED_BUDGET: i32 = 64;

function inlAnnHasInline(annHead: usize): bool {
  let cur: usize = annHead;
  while (cur != 0) {
    let an = cur as AstNode;
    if (an.kind != NK_ANNOTATION) break;
    if (an.nameLen == 6 && inlStrEq(an.namePtr, 6, "inline" as usize, 6)) return true;
    cur = an.next;
  }
  return false;
}

function fnHasInlineAnn(fnPtr: usize): bool {
  if (fnPtr == 0) return false;
  let d = fnPtr as AstNode;
  if (d.typeNode != 0 && inlAnnHasInline(d.typeNode)) return true;
  if (d.left != 0 && inlAnnHasInline(d.left)) return true;
  return false;
}

function isLoadIntrinsicCall(n: AstNode): bool {
  if (n.kind != NK_CALL || n.left == 0) return false;
  let cal = n.left as AstNode;
  return cal.kind == NK_IDENT && cal.nameLen == 4 && inlStrEq(cal.namePtr, 4, "load" as usize, 4);
}

function countSubstNodes(exprPtr: usize, paramsHead: usize, argsHead: usize, budget: i32): i32 {
  if (exprPtr == 0) return 0;
  if (budget <= 0) return 1;
  let n = exprPtr as AstNode;
  if (n.kind == NK_IDENT && paramsHead != 0) {
    let p = paramsHead;
    let a = argsHead;
    while (p != 0 && a != 0) {
      let pn = p as AstNode;
      if (inlStrEq(pn.namePtr, pn.nameLen, n.namePtr, n.nameLen)) {
        return countSubstNodes(a, 0, 0, budget);
      }
      p = pn.next;
      a = (a as AstNode).next;
    }
  }
  let total: i32 = 1;
  if (n.left != 0) {
    total += countSubstNodes(n.left, paramsHead, argsHead, budget - total);
    if (total > budget) return total;
  }
  if (n.right != 0) {
    total += countSubstNodes(n.right, paramsHead, argsHead, budget - total);
    if (total > budget) return total;
  }
  if (n.extra != 0) {
    total += countSubstNodes(n.extra, paramsHead, argsHead, budget - total);
    if (total > budget) return total;
  }
  let arg = n.firstChild;
  while (arg != 0) {
    total += countSubstNodes(arg, paramsHead, argsHead, budget - total);
    if (total > budget) return total;
    arg = (arg as AstNode).next;
  }
  return total;
}

function cloneAndSubst(exprPtr: usize, paramsHead: usize, argsHead: usize): usize {
  if (exprPtr == 0) return 0;
  let n = exprPtr as AstNode;
  if (n.kind == NK_IDENT) {
    let p = paramsHead;
    let a = argsHead;
    while (p != 0 && a != 0) {
      let pn = p as AstNode;
      if (inlStrEq(pn.namePtr, pn.nameLen, n.namePtr, n.nameLen)) {
        return cloneAndSubst(a, 0, 0);
      }
      p = pn.next;
      a = (a as AstNode).next;
    }
  }
  let cPtr = newNode(n.kind, n.line, n.col);
  let c = cPtr as AstNode;
  c.op = n.op;
  c.intVal = n.intVal;
  c.intVal64 = n.intVal64;
  c.floatVal = n.floatVal;
  c.namePtr = n.namePtr;
  c.nameLen = n.nameLen;
  c.typeNode = n.typeNode;
  c.left = cloneAndSubst(n.left, paramsHead, argsHead);
  c.right = cloneAndSubst(n.right, paramsHead, argsHead);
  c.extra = cloneAndSubst(n.extra, paramsHead, argsHead);
  let arg = n.firstChild;
  let prevArg: usize = 0;
  while (arg != 0) {
    let clonedArg = cloneAndSubst(arg, paramsHead, argsHead);
    if (prevArg == 0) c.firstChild = clonedArg;
    else (prevArg as AstNode).next = clonedArg;
    prevArg = clonedArg;
    arg = (arg as AstNode).next;
  }
  return cPtr;
}

function isSimpleLeafExpr(exprPtr: usize): bool {
  if (exprPtr == 0) return false;
  let n = exprPtr as AstNode;
  if (n.kind == NK_INT || n.kind == NK_FLOAT || n.kind == NK_BOOL || n.kind == NK_IDENT) return true;
  if (n.kind == NK_UNARY || n.kind == NK_CAST || n.kind == NK_MEMBER) return isSimpleLeafExpr(n.left);
  if (n.kind == NK_BINARY) return isSimpleLeafExpr(n.left) && isSimpleLeafExpr(n.right);
  if (n.kind == NK_TERNARY) return isSimpleLeafExpr(n.left) && isSimpleLeafExpr(n.right) && isSimpleLeafExpr(n.extra);
  if (isLoadIntrinsicCall(n) && n.firstChild != 0 && (n.firstChild as AstNode).next == 0) {
    return isSimpleLeafExpr(n.firstChild);
  }
  return false;
}

function allArgsSimple(argHead: usize): bool {
  let a = argHead;
  while (a != 0) {
    if (!isSimpleLeafExpr(a)) return false;
    a = (a as AstNode).next;
  }
  return true;
}

function findInlineableLeaf(progPtr: usize, namePtr: usize, nameLen: i32): usize {
  let cur = (progPtr as AstNode).firstChild;
  while (cur != 0) {
    let d = cur as AstNode;
    if (d.kind == NK_FN && (d.op & 2) == 0 && d.extLen == 0 && inlStrEq(d.namePtr, d.nameLen, namePtr, nameLen)) {
      if (d.right != 0 && (d.right as AstNode).kind == NK_BLOCK) {
        let s = (d.right as AstNode).firstChild;
        if (s != 0 && (s as AstNode).next == 0 && (s as AstNode).kind == NK_RETURN) {
          let retExpr = (s as AstNode).left;
          if (isSimpleLeafExpr(retExpr)) return cur;
        }
      }
    }
    cur = d.next;
  }
  return 0;
}

function inlineInExpr(progPtr: usize, exprPtr: usize, depth: i32): usize {
  if (exprPtr == 0 || depth > 4) return exprPtr;
  let n = exprPtr as AstNode;
  if (n.kind == NK_CALL && n.left != 0) {
    let prevA: usize = 0;
    let a = n.firstChild;
    while (a != 0) {
      let nxt = (a as AstNode).next;
      let na = inlineInExpr(progPtr, a, depth + 1);
      if (na != a) {
        (na as AstNode).next = nxt;
        if (prevA == 0) n.firstChild = na;
        else (prevA as AstNode).next = na;
      }
      prevA = na;
      a = nxt;
    }
    let callee = n.left as AstNode;
    if (callee.kind == NK_IDENT && allArgsSimple(n.firstChild)) {
      let leafPtr = findInlineableLeaf(progPtr, callee.namePtr, callee.nameLen);
      if (leafPtr != 0) {
        let leaf = leafPtr as AstNode;
        let retStmt = ((leaf.right as AstNode).firstChild) as AstNode;
        let budget: i32 = INLINE_ANNOTATED_BUDGET if fnHasInlineAnn(leafPtr) else INLINE_NODE_BUDGET;
        if (countSubstNodes(retStmt.left, leaf.firstChild, n.firstChild, budget) <= budget) {
          return cloneAndSubst(retStmt.left, leaf.firstChild, n.firstChild);
        }
      }
    }
    return exprPtr;
  }
  if (n.kind == NK_UNARY || n.kind == NK_CAST) {
    n.left = inlineInExpr(progPtr, n.left, depth);
  } else if (n.kind == NK_BINARY || n.kind == NK_ASSIGN) {
    n.left = inlineInExpr(progPtr, n.left, depth);
    n.right = inlineInExpr(progPtr, n.right, depth);
  } else if (n.kind == NK_TERNARY) {
    n.left = inlineInExpr(progPtr, n.left, depth);
    n.right = inlineInExpr(progPtr, n.right, depth);
    n.extra = inlineInExpr(progPtr, n.extra, depth);
  }
  return exprPtr;
}

function inlineInStmt(progPtr: usize, stmtPtr: usize): void {
  if (stmtPtr == 0) return;
  let n = stmtPtr as AstNode;
  if (n.kind == NK_BLOCK) {
    let c = n.firstChild;
    while (c != 0) {
      inlineInStmt(progPtr, c);
      c = (c as AstNode).next;
    }
  } else if (n.kind == NK_LET) {
    if (n.typeNode == 0 && n.right != 0 && (n.right as AstNode).kind == NK_CALL) {
      let rCall = n.right as AstNode;
      if (rCall.left != 0 && (rCall.left as AstNode).kind == NK_IDENT) {
        let cal = rCall.left as AstNode;
        let leafPtr = findInlineableLeaf(progPtr, cal.namePtr, cal.nameLen);
        if (leafPtr != 0) n.typeNode = (leafPtr as AstNode).extra;
      }
    }
    n.right = inlineInExpr(progPtr, n.right, 0);
  } else if (n.kind == NK_RETURN || n.kind == NK_EXPR_STMT) {
    n.left = inlineInExpr(progPtr, n.left, 0);
  } else if (n.kind == NK_IF) {
    n.left = inlineInExpr(progPtr, n.left, 0);
    inlineInStmt(progPtr, n.firstChild);
    inlineInStmt(progPtr, n.right);
  } else if (n.kind == NK_WHILE) {
    n.left = inlineInExpr(progPtr, n.left, 0);
    inlineInStmt(progPtr, n.firstChild);
  }
}

export function inlineProgram(progPtr: usize): void {
  let cur = (progPtr as AstNode).firstChild;
  while (cur != 0) {
    let d = cur as AstNode;
    if (d.kind == NK_FN && (d.op & 2) == 0 && d.extLen == 0) {
      inlineInStmt(progPtr, d.right);
    }
    cur = d.next;
  }
}

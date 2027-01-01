// SPDX-License-Identifier: AGPL-3.0-or-later
// ML Kernel Fusion (`@fuse`) & `@autotune` Metadata Pass.
// Identifies `@fuse` functions, applies algebraic ML canonicalizations (e.g. `x + 0`, `x * 1`,
// `x * 0` folding in fused elementwise chains), and counts `@autotune` annotated kernels.

import { sliceEq } from "../../stage0/arena";
import {
  AstNode,
  NK_ANNOTATION,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_BREAK,
  NK_CONTINUE,
  NK_FLOAT,
  NK_FN,
  NK_FOR,
  NK_IDENT,
  NK_INDEX,
  NK_INT,
  NK_LET,
  NK_RETURN,
} from "../../stage0/ast";
import { TK_LT, TK_PLUS, TK_PLUSEQ, TK_STAR } from "../../stage0/lexer";

let gFusedCount: i32 = 0;
let gFusedLoopCount: i32 = 0;
let gFuseRejectedDeps: i32 = 0;
let gAutotuneCount: i32 = 0;

export function tensorFusedCount(): i32 {
  return gFusedCount;
}

export function tensorFusedLoopCount(): i32 {
  return gFusedLoopCount;
}

export function tensorFuseRejectedDeps(): i32 {
  return gFuseRejectedDeps;
}

export function tensorAutotuneCount(): i32 {
  return gAutotuneCount;
}

function hasFnAnn(fnPtr: usize, namePtr: usize, nameLen: i32): bool {
  let d: AstNode = fnPtr as AstNode;
  let annPtr: usize = d.typeNode;
  while (annPtr != 0) {
    let ann: AstNode = annPtr as AstNode;
    if (ann.kind == NK_ANNOTATION && sliceEq(ann.namePtr, ann.nameLen, namePtr, nameLen)) {
      return true;
    }
    annPtr = ann.next;
  }
  return false;
}

function isZeroLit(p: usize): bool {
  if (p == 0) return false;
  let n: AstNode = p as AstNode;
  if (n.kind == NK_FLOAT && n.floatVal == 0.0) return true;
  if (n.kind == NK_INT && n.intVal == 0) return true;
  return false;
}

function isOneLit(p: usize): bool {
  if (p == 0) return false;
  let n: AstNode = p as AstNode;
  if (n.kind == NK_FLOAT && n.floatVal == 1.0) return true;
  if (n.kind == NK_INT && n.intVal == 1) return true;
  return false;
}

function overwriteNode(dstPtr: usize, srcPtr: usize): void {
  let d: AstNode = dstPtr as AstNode;
  let s: AstNode = srcPtr as AstNode;
  d.kind = s.kind;
  d.op = s.op;
  d.intVal = s.intVal;
  d.intVal64 = s.intVal64;
  d.floatVal = s.floatVal;
  d.namePtr = s.namePtr;
  d.nameLen = s.nameLen;
  d.left = s.left;
  d.right = s.right;
  d.extra = s.extra;
  d.firstChild = s.firstChild;
}

function hasLoopControlFlow(nodePtr: usize, depth: i32): bool {
  if (nodePtr == 0 || depth > 64) return false;
  let n: AstNode = nodePtr as AstNode;
  if (n.kind == NK_RETURN || n.kind == NK_BREAK || n.kind == NK_CONTINUE) return true;
  if (hasLoopControlFlow(n.left, depth + 1)) return true;
  if (hasLoopControlFlow(n.right, depth + 1)) return true;
  if (hasLoopControlFlow(n.extra, depth + 1)) return true;
  let c: usize = n.firstChild;
  while (c != 0) {
    if (hasLoopControlFlow(c, depth + 1)) return true;
    c = (c as AstNode).next;
  }
  return false;
}

function isSimpleUnitForLoop(loopPtr: usize): bool {
  if (loopPtr == 0) return false;
  let ln: AstNode = loopPtr as AstNode;
  if (ln.kind != NK_FOR || ln.extra == 0 || ln.left == 0 || ln.right == 0 || ln.firstChild == 0) return false;
  let ini: AstNode = ln.extra as AstNode;
  if (ini.kind != NK_LET || ini.right == 0 || ini.nameLen <= 0) return false;
  if (!isZeroLit(ini.right)) return false;
  let cond: AstNode = ln.left as AstNode;
  if (cond.kind != NK_BINARY || cond.op != TK_LT || cond.left == 0 || cond.right == 0) return false;
  let cl: AstNode = cond.left as AstNode;
  if (cl.kind != NK_IDENT || !sliceEq(cl.namePtr, cl.nameLen, ini.namePtr, ini.nameLen)) return false;
  let cr: AstNode = cond.right as AstNode;
  if (cr.kind != NK_IDENT && cr.kind != NK_INT) return false;
  let step: AstNode = ln.right as AstNode;
  if (step.kind != NK_ASSIGN || step.op != TK_PLUSEQ || step.left == 0 || step.right == 0) return false;
  let sl: AstNode = step.left as AstNode;
  if (sl.kind != NK_IDENT || !sliceEq(sl.namePtr, sl.nameLen, ini.namePtr, ini.nameLen)) return false;
  if (!isOneLit(step.right)) return false;
  let body: AstNode = ln.firstChild as AstNode;
  if (body.kind != NK_BLOCK) return false;
  if (hasLoopControlFlow(ln.firstChild, 0)) return false;
  return true;
}

function exprMentionsIdent(nodePtr: usize, namePtr: usize, nameLen: i32, depth: i32): bool {
  if (nodePtr == 0 || depth > 48) return false;
  let n: AstNode = nodePtr as AstNode;
  if (n.kind == NK_IDENT && sliceEq(n.namePtr, n.nameLen, namePtr, nameLen)) return true;
  if (exprMentionsIdent(n.left, namePtr, nameLen, depth + 1)) return true;
  if (exprMentionsIdent(n.right, namePtr, nameLen, depth + 1)) return true;
  if (exprMentionsIdent(n.extra, namePtr, nameLen, depth + 1)) return true;
  let c: usize = n.firstChild;
  while (c != 0) {
    if (exprMentionsIdent(c, namePtr, nameLen, depth + 1)) return true;
    c = (c as AstNode).next;
  }
  return false;
}

function hasLoopCarriedDep(nodePtr: usize, ivPtr: usize, ivLen: i32, depth: i32): bool {
  if (nodePtr == 0 || depth > 64) return false;
  let n: AstNode = nodePtr as AstNode;
  if (n.kind == NK_INDEX && n.right != 0) {
    let idx: AstNode = n.right as AstNode;
    let isBareIv: bool = idx.kind == NK_IDENT && sliceEq(idx.namePtr, idx.nameLen, ivPtr, ivLen);
    let isConst: bool = idx.kind == NK_INT;
    if (!isBareIv && !isConst && exprMentionsIdent(n.right, ivPtr, ivLen, 0)) {
      return true;
    }
  }
  if (hasLoopCarriedDep(n.left, ivPtr, ivLen, depth + 1)) return true;
  if (hasLoopCarriedDep(n.right, ivPtr, ivLen, depth + 1)) return true;
  if (hasLoopCarriedDep(n.extra, ivPtr, ivLen, depth + 1)) return true;
  let c: usize = n.firstChild;
  while (c != 0) {
    if (hasLoopCarriedDep(c, ivPtr, ivLen, depth + 1)) return true;
    c = (c as AstNode).next;
  }
  return false;
}

function canFuseForPair(aPtr: usize, bPtr: usize): bool {
  if (!isSimpleUnitForLoop(aPtr) || !isSimpleUnitForLoop(bPtr)) return false;
  let a: AstNode = aPtr as AstNode;
  let b: AstNode = bPtr as AstNode;
  let ia: AstNode = a.extra as AstNode;
  let ib: AstNode = b.extra as AstNode;
  if (!sliceEq(ia.namePtr, ia.nameLen, ib.namePtr, ib.nameLen)) return false;
  let ba: AstNode = (a.left as AstNode).right as AstNode;
  let bb: AstNode = (b.left as AstNode).right as AstNode;
  if (ba.kind != bb.kind) return false;
  if (ba.kind == NK_INT) {
    if (ba.intVal != bb.intVal) return false;
  } else if (!sliceEq(ba.namePtr, ba.nameLen, bb.namePtr, bb.nameLen)) {
    return false;
  }
  if (hasLoopCarriedDep(a.firstChild, ia.namePtr, ia.nameLen, 0) || hasLoopCarriedDep(b.firstChild, ib.namePtr, ib.nameLen, 0)) {
    gFuseRejectedDeps += 1;
    return false;
  }
  return true;
}

function remapLocalIdx(nodePtr: usize, fromIdx: i32, toIdx: i32, depth: i32): void {
  if (nodePtr == 0 || depth > 64 || fromIdx < 0 || fromIdx == toIdx) return;
  let n: AstNode = nodePtr as AstNode;
  if (n.kind == NK_IDENT && n.resolvedIdx == fromIdx) {
    n.resolvedIdx = toIdx;
  }
  remapLocalIdx(n.left, fromIdx, toIdx, depth + 1);
  remapLocalIdx(n.right, fromIdx, toIdx, depth + 1);
  remapLocalIdx(n.extra, fromIdx, toIdx, depth + 1);
  let c: usize = n.firstChild;
  while (c != 0) {
    remapLocalIdx(c, fromIdx, toIdx, depth + 1);
    c = (c as AstNode).next;
  }
}

function appendBlockStmts(dstBlkPtr: usize, srcBlkPtr: usize): void {
  let dst: AstNode = dstBlkPtr as AstNode;
  let src: AstNode = srcBlkPtr as AstNode;
  if (src.firstChild == 0) return;
  if (dst.firstChild == 0) {
    dst.firstChild = src.firstChild;
    return;
  }
  let tail: usize = dst.firstChild;
  while ((tail as AstNode).next != 0) {
    tail = (tail as AstNode).next;
  }
  (tail as AstNode).next = src.firstChild;
}

function fuseNode(nodePtr: usize, depth: i32): i32 {
  if (nodePtr == 0 || depth > 96) return 0;
  let n: AstNode = nodePtr as AstNode;
  let rewrites: i32 = 0;
  rewrites += fuseNode(n.left, depth + 1);
  rewrites += fuseNode(n.right, depth + 1);
  rewrites += fuseNode(n.extra, depth + 1);
  if (n.kind == NK_BLOCK) {
    let s1: usize = n.firstChild;
    while (s1 != 0) {
      let s2: usize = (s1 as AstNode).next;
      if (s2 != 0 && canFuseForPair(s1, s2)) {
        let ia: AstNode = (s1 as AstNode).extra as AstNode;
        let ib: AstNode = (s2 as AstNode).extra as AstNode;
        remapLocalIdx((s2 as AstNode).firstChild, ib.resolvedIdx, ia.resolvedIdx, 0);
        appendBlockStmts((s1 as AstNode).firstChild, (s2 as AstNode).firstChild);
        (s1 as AstNode).next = (s2 as AstNode).next;
        gFusedLoopCount += 1;
        rewrites += 1;
        continue;
      }
      s1 = s2;
    }
  }
  let c: usize = n.firstChild;
  while (c != 0) {
    rewrites += fuseNode(c, depth + 1);
    c = (c as AstNode).next;
  }
  if (n.kind == NK_BINARY && n.left != 0 && n.right != 0) {
    if (n.op == TK_PLUS) {
      if (isZeroLit(n.right)) { overwriteNode(nodePtr, n.left); rewrites += 1; }
      else if (isZeroLit(n.left)) { overwriteNode(nodePtr, n.right); rewrites += 1; }
    } else if (n.op == TK_STAR) {
      if (isOneLit(n.right)) { overwriteNode(nodePtr, n.left); rewrites += 1; }
      else if (isOneLit(n.left)) { overwriteNode(nodePtr, n.right); rewrites += 1; }
      else if (isZeroLit(n.right)) { overwriteNode(nodePtr, n.right); rewrites += 1; }
      else if (isZeroLit(n.left)) { overwriteNode(nodePtr, n.left); rewrites += 1; }
    }
  }
  return rewrites;
}

export function tensorFuseProgram(progPtr: usize): i32 {
  gFusedCount = 0;
  gFusedLoopCount = 0;
  gFuseRejectedDeps = 0;
  gAutotuneCount = 0;
  if (progPtr == 0) return 0;
  let cur: usize = (progPtr as AstNode).firstChild;
  while (cur != 0) {
    let d: AstNode = cur as AstNode;
    if (d.kind == NK_FN && (d.op & 2) == 0) {
      if (hasFnAnn(cur, "fuse" as usize, 4)) {
        gFusedCount += 1;
        fuseNode(d.right, 0);
      }
      if (hasFnAnn(cur, "autotune" as usize, 8)) {
        gAutotuneCount += 1;
      }
    }
    cur = d.next;
  }
  return gFusedCount;
}

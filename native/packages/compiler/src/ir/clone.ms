// SPDX-License-Identifier: AGPL-3.0-or-later
// Canonical AST node and subtree cloning utilities shared across compiler passes.
// Copies all scalar and structural AstNode fields (including intVal64, fileId, endLine, endCol, throwsType).
import { AstNode, appendChild, newNode } from "./ast";

export const MAX_AST_CLONE_DEPTH: i32 = 128;

export function copyAstNodeScalars(dst: AstNode, src: AstNode): void {
  dst.op = src.op;
  dst.intVal = src.intVal;
  dst.intVal64 = src.intVal64;
  dst.floatVal = src.floatVal;
  dst.namePtr = src.namePtr;
  dst.nameLen = src.nameLen;
  dst.extPtr = src.extPtr;
  dst.extLen = src.extLen;
  dst.endLine = src.endLine;
  dst.endCol = src.endCol;
  dst.fileId = src.fileId;
}

export function cloneAstNode(node: AstNode?): AstNode? {
  if (node == null) return null;
  let src = node;
  let dst = newNode(src.kind, src.line, src.col);
  copyAstNodeScalars(dst, src);
  return dst;
}

export function cloneAstChain(head: AstNode?, depth: i32): AstNode? {
  if (head == null || depth > MAX_AST_CLONE_DEPTH) return null;
  let outHead: AstNode? = null;
  let outTail: AstNode? = null;
  let cur: AstNode? = head;
  while (cur != null) {
    let cloned = cloneAstTree(cur, depth);
    if (cloned != null) {
      cloned.next = null;
      if (outTail == null) outHead = cloned;
      else outTail.next = cloned;
      outTail = cloned;
    }
    cur = cur.next;
  }
  return outHead;
}

export function cloneAstTree(node: AstNode?, depth: i32): AstNode? {
  if (node == null || depth > MAX_AST_CLONE_DEPTH) return null;
  let src = node;
  let dst = newNode(src.kind, src.line, src.col);
  copyAstNodeScalars(dst, src);
  dst.typeNode = cloneAstChain(src.typeNode, depth + 1);
  dst.throwsType = cloneAstChain(src.throwsType, depth + 1);
  dst.left = cloneAstChain(src.left, depth + 1);
  dst.right = cloneAstChain(src.right, depth + 1);
  dst.extra = cloneAstChain(src.extra, depth + 1);
  let ch = src.firstChild;
  while (ch != null) {
    appendChild(dst, cloneAstTree(ch, depth + 1));
    ch = ch.next;
  }
  return dst;
}

export function cloneTypeNodeDepth(ty: AstNode?, depth: i32): AstNode? {
  if (ty == null || depth > MAX_AST_CLONE_DEPTH) return null;
  let src = ty;
  let dst = newNode(src.kind, src.line, src.col);
  copyAstNodeScalars(dst, src);
  let ch = src.firstChild;
  while (ch != null) {
    appendChild(dst, cloneTypeNodeDepth(ch, depth + 1));
    ch = ch.next;
  }
  if (src.right != null) dst.right = cloneTypeNodeDepth(src.right, depth + 1);
  return dst;
}

export function cloneTypeNode(ty: AstNode?): AstNode? {
  return cloneTypeNodeDepth(ty, 0);
}

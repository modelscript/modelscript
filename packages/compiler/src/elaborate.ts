// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc, sliceEq } from "./arena";
import {
  AstNode,
  NK_ENTITY,
  NK_FIELD,
  NK_METACLASS,
  NK_PROP,
  NK_RECORD_LIT,
  NK_STRUCT,
  NK_SYM_BLOCK,
  appendChild,
  newNode,
} from "./ast";

function findDeclByName(progPtr: usize, namePtr: usize, nameLen: i32): usize {
  let cur = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
    if (
      (d.kind == NK_METACLASS || d.kind == NK_ENTITY || d.kind == NK_STRUCT) &&
      sliceEq(d.namePtr, d.nameLen, namePtr, nameLen)
    ) {
      return cur;
    }
    cur = d.next;
  }
  return 0;
}

function findProp(listParentPtr: usize, namePtr: usize, nameLen: i32): usize {
  let cur = changetype<AstNode>(listParentPtr).firstChild;
  while (cur != 0) {
    let p = changetype<AstNode>(cur);
    if ((p.kind == NK_PROP || p.kind == NK_FIELD) && sliceEq(p.namePtr, p.nameLen, namePtr, nameLen)) {
      return cur;
    }
    cur = p.next;
  }
  return 0;
}

function cloneProp(srcPtr: usize): usize {
  let src = changetype<AstNode>(srcPtr);
  let dstPtr = newNode(NK_PROP, src.line, src.col);
  let dst = changetype<AstNode>(dstPtr);
  dst.namePtr = src.namePtr;
  dst.nameLen = src.nameLen;
  dst.typeNode = src.typeNode;
  dst.right = src.right;
  return dstPtr;
}

// Deep-merges properties from `srcParentPtr` into `dstParentPtr` (dst wins on scalar/leaf, merges on nested NK_RECORD_LIT)
export function deepMergeProps(dstParentPtr: usize, srcParentPtr: usize): void {
  if (srcParentPtr == 0 || dstParentPtr == 0) return;
  let cur = changetype<AstNode>(srcParentPtr).firstChild;
  while (cur != 0) {
    let sProp = changetype<AstNode>(cur);
    if (sProp.kind == NK_PROP || sProp.kind == NK_FIELD) {
      let existingPtr = findProp(dstParentPtr, sProp.namePtr, sProp.nameLen);
      if (existingPtr == 0) {
        appendChild(dstParentPtr, cloneProp(cur));
      } else {
        let existing = changetype<AstNode>(existingPtr);
        if (existing.typeNode == 0 && sProp.typeNode != 0) {
          existing.typeNode = sProp.typeNode;
        }
        if (
          existing.right != 0 &&
          sProp.right != 0 &&
          changetype<AstNode>(existing.right).kind == NK_RECORD_LIT &&
          changetype<AstNode>(sProp.right).kind == NK_RECORD_LIT
        ) {
          // Clone existing record if needed, then merge src defaults underneath
          deepMergeProps(existing.right, sProp.right);
        } else if (existing.right == 0 && sProp.right != 0) {
          existing.right = sProp.right;
        }
      }
    } else if (sProp.kind == NK_SYM_BLOCK) {
      // Inherit symbolic blocks (equations, requires, rules) from base/metaclass
      let blkPtr = newNode(NK_SYM_BLOCK, sProp.line, sProp.col);
      let blk = changetype<AstNode>(blkPtr);
      blk.namePtr = sProp.namePtr;
      blk.nameLen = sProp.nameLen;
      blk.firstChild = sProp.firstChild;
      appendChild(dstParentPtr, blkPtr);
    }
    cur = sProp.next;
  }
}

function elaborateEntity(progPtr: usize, entPtr: usize, depth: i32): void {
  if (entPtr == 0 || depth > 32) return;
  let ent = changetype<AstNode>(entPtr);
  if (ent.resolvedIdx == 9999) return; // already elaborated
  ent.resolvedIdx = 9999;

  // 1. Inherit from base entity (`: Base`)
  if (ent.left != 0) {
    let baseRef = changetype<AstNode>(ent.left);
    let basePtr = findDeclByName(progPtr, baseRef.namePtr, baseRef.nameLen);
    if (basePtr != 0) {
      elaborateEntity(progPtr, basePtr, depth + 1);
      deepMergeProps(entPtr, basePtr);
    }
  }

  // 2. Inherit from metaclass (`Model Foo { ... }`)
  if (ent.typeNode != 0) {
    let metaRef = changetype<AstNode>(ent.typeNode);
    let metaPtr = findDeclByName(progPtr, metaRef.namePtr, metaRef.nameLen);
    if (metaPtr != 0) {
      elaborateEntity(progPtr, metaPtr, depth + 1);
      deepMergeProps(entPtr, metaPtr);
    }
  }
}

export function elaborateProgram(progPtr: usize): void {
  let cur = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let decl = changetype<AstNode>(cur);
    if (decl.kind == NK_METACLASS || decl.kind == NK_ENTITY) {
      elaborateEntity(progPtr, cur, 0);
    }
    cur = decl.next;
  }
  // Reset resolvedIdx before checker runs
  cur = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let decl = changetype<AstNode>(cur);
    if (decl.kind == NK_METACLASS || decl.kind == NK_ENTITY) {
      decl.resolvedIdx = 0;
    }
    cur = decl.next;
  }
  let _a = alloc(0);
}

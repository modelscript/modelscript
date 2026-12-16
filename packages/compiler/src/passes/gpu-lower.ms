// SPDX-License-Identifier: AGPL-3.0-or-later
import { sliceEq } from "../../stage0/arena";
import { AstNode, NK_ANNOTATION, NK_FN } from "../../stage0/ast";

export function isKernelFn(fnPtr: usize): bool {
  if (fnPtr == 0) return false;
  let d: AstNode = changetype<AstNode>(fnPtr);
  if (d.kind != NK_FN) return false;
  let annPtr: usize = d.typeNode;
  while (annPtr != 0) {
    let ann: AstNode = changetype<AstNode>(annPtr);
    if (ann.kind == NK_ANNOTATION && sliceEq(ann.namePtr, ann.nameLen, "kernel" as usize, 6)) {
      return true;
    }
    annPtr = ann.next;
  }
  return false;
}

export function findKernelFn(progPtr: usize): usize {
  if (progPtr == 0) return 0;
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_FN && (d.op & 2) == 0 && isKernelFn(cur)) {
      return cur;
    }
    cur = d.next;
  }
  cur = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_FN && (d.op & 2) == 0 && sliceEq(d.namePtr, d.nameLen, "main" as usize, 4)) {
      return cur;
    }
    cur = d.next;
  }
  return 0;
}

export function getKernelWorkgroupSize(fnPtr: usize): i32 {
  if (fnPtr == 0) return 64;
  let d: AstNode = changetype<AstNode>(fnPtr);
  if (d.kind != NK_FN) return 64;
  let annPtr: usize = d.typeNode;
  while (annPtr != 0) {
    let ann: AstNode = changetype<AstNode>(annPtr);
    if (ann.kind == NK_ANNOTATION && sliceEq(ann.namePtr, ann.nameLen, "kernel" as usize, 6)) {
      return ann.intVal > 0 ? ann.intVal : 64;
    }
    annPtr = ann.next;
  }
  return 64;
}

function hasFnAnnotation(fnPtr: usize, namePtr: usize, nameLen: i32): bool {
  if (fnPtr == 0) return false;
  let d: AstNode = changetype<AstNode>(fnPtr);
  if (d.kind != NK_FN) return false;
  let annPtr: usize = d.typeNode;
  while (annPtr != 0) {
    let ann: AstNode = changetype<AstNode>(annPtr);
    if (ann.kind == NK_ANNOTATION && sliceEq(ann.namePtr, ann.nameLen, namePtr, nameLen)) {
      return true;
    }
    annPtr = ann.next;
  }
  return false;
}

export function isVertexFn(fnPtr: usize): bool {
  return hasFnAnnotation(fnPtr, "vertex" as usize, 6);
}

export function isFragmentFn(fnPtr: usize): bool {
  return hasFnAnnotation(fnPtr, "fragment" as usize, 8);
}

export function findVertexFn(progPtr: usize): usize {
  if (progPtr == 0) return 0;
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_FN && (d.op & 2) == 0 && isVertexFn(cur)) {
      return cur;
    }
    cur = d.next;
  }
  return 0;
}

export function findFragmentFn(progPtr: usize): usize {
  if (progPtr == 0) return 0;
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_FN && (d.op & 2) == 0 && isFragmentFn(cur)) {
      return cur;
    }
    cur = d.next;
  }
  return 0;
}

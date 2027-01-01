// SPDX-License-Identifier: AGPL-3.0-or-later
import { sliceEq } from "../../stage0/arena";
import { AstNode, NK_ANNOTATION, NK_FN } from "../../stage0/ast";

export function isKernelFn(fnPtr: usize): bool {
  if (fnPtr == 0) return false;
  let d: AstNode = fnPtr as AstNode;
  if (d.kind != NK_FN) return false;
  let annPtr: usize = d.typeNode;
  while (annPtr != 0) {
    let ann: AstNode = annPtr as AstNode;
    if (ann.kind == NK_ANNOTATION && sliceEq(ann.namePtr, ann.nameLen, "kernel" as usize, 6)) {
      return true;
    }
    annPtr = ann.next;
  }
  return false;
}

export function findKernelFn(progPtr: usize): usize {
  if (progPtr == 0) return 0;
  let cur: usize = (progPtr as AstNode).firstChild;
  while (cur != 0) {
    let d: AstNode = cur as AstNode;
    if (d.kind == NK_FN && (d.op & 2) == 0 && isKernelFn(cur)) {
      return cur;
    }
    cur = d.next;
  }
  cur = (progPtr as AstNode).firstChild;
  while (cur != 0) {
    let d: AstNode = cur as AstNode;
    if (d.kind == NK_FN && (d.op & 2) == 0 && sliceEq(d.namePtr, d.nameLen, "main" as usize, 4)) {
      return cur;
    }
    cur = d.next;
  }
  return 0;
}

function getKernelAnnIntArg(fnPtr: usize, annName: ptr<u8>, annNameLen: i32, argIdx: i32, defaultVal: i32): i32 {
  if (fnPtr == 0) return defaultVal;
  let d: AstNode = fnPtr as AstNode;
  if (d.kind != NK_FN) return defaultVal;
  let annPtr: usize = d.typeNode;
  while (annPtr != 0) {
    let ann: AstNode = annPtr as AstNode;
    if (ann.kind == NK_ANNOTATION && sliceEq(ann.namePtr, ann.nameLen, annName as usize, annNameLen)) {
      let c: usize = ann.firstChild;
      let idx: i32 = 0;
      while (c != 0) {
        if (idx == argIdx) {
          let cn: AstNode = c as AstNode;
          if (cn.intVal > 0) return cn.intVal;
          break;
        }
        idx += 1;
        c = (c as AstNode).next;
      }
      if (argIdx == 0 && ann.intVal > 0) return ann.intVal;
      return defaultVal;
    }
    annPtr = ann.next;
  }
  return defaultVal;
}

export function getKernelWorkgroupSize(fnPtr: usize): i32 {
  return getKernelAnnIntArg(fnPtr, "kernel" as ptr<u8>, 6, 0, 64);
}

export function getKernelWorkgroupSizeY(fnPtr: usize): i32 {
  return getKernelAnnIntArg(fnPtr, "kernel" as ptr<u8>, 6, 1, 1);
}

export function getKernelWorkgroupSizeZ(fnPtr: usize): i32 {
  return getKernelAnnIntArg(fnPtr, "kernel" as ptr<u8>, 6, 2, 1);
}

export function getKernelSharedFloats(fnPtr: usize): i32 {
  let n: i32 = getKernelAnnIntArg(fnPtr, "shared_mem" as ptr<u8>, 10, 0, 256);
  if (n < 16) return 16;
  if (n > 16384) return 16384;
  return n;
}

function hasFnAnnotation(fnPtr: usize, namePtr: usize, nameLen: i32): bool {
  if (fnPtr == 0) return false;
  let d: AstNode = fnPtr as AstNode;
  if (d.kind != NK_FN) return false;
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

export function isVertexFn(fnPtr: usize): bool {
  return hasFnAnnotation(fnPtr, "vertex" as usize, 6);
}

export function isFragmentFn(fnPtr: usize): bool {
  return hasFnAnnotation(fnPtr, "fragment" as usize, 8);
}

export function findVertexFn(progPtr: usize): usize {
  if (progPtr == 0) return 0;
  let cur: usize = (progPtr as AstNode).firstChild;
  while (cur != 0) {
    let d: AstNode = cur as AstNode;
    if (d.kind == NK_FN && (d.op & 2) == 0 && isVertexFn(cur)) {
      return cur;
    }
    cur = d.next;
  }
  return 0;
}

export function findFragmentFn(progPtr: usize): usize {
  if (progPtr == 0) return 0;
  let cur: usize = (progPtr as AstNode).firstChild;
  while (cur != 0) {
    let d: AstNode = cur as AstNode;
    if (d.kind == NK_FN && (d.op & 2) == 0 && isFragmentFn(cur)) {
      return cur;
    }
    cur = d.next;
  }
  return 0;
}

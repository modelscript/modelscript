// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 1: Linear-memory CST Arena ported from @modelscript/dsl
import { alloc } from "../stage0/arena";

export struct CstNode {
  kind: i32;
  start: i32;
  end: i32;
  firstChild: i32;
  lastChild: i32;
  nextSibling: i32;
  fieldId: i32;
}

export struct CstArena {
  nodesPtr: usize;
  nodeCount: i32;
  nodeCap: i32;
  srcPtr: usize;
  srcLen: i32;
}

export const CST_NODE_SIZE: i32 = 28;
export const CST_ERROR: i32 = -99;
export const CST_ANON_LIST: i32 = -98;

export function cstNewArena(srcPtr: usize, srcLen: i32, initCap: i32): usize {
  let cap: i32 = initCap > 16 ? initCap : 64;
  let aPtr: usize = alloc(24);
  let a: CstArena = changetype<CstArena>(aPtr);
  a.nodesPtr = alloc(cap * CST_NODE_SIZE);
  a.nodeCount = 0;
  a.nodeCap = cap;
  a.srcPtr = srcPtr;
  a.srcLen = srcLen;
  return aPtr;
}

@unsafe
export function cstNodePtr(arenaPtr: usize, id: i32): usize {
  let a: CstArena = changetype<CstArena>(arenaPtr);
  return a.nodesPtr + ((id * CST_NODE_SIZE) as usize);
}

@unsafe
export function cstNewNode(arenaPtr: usize, kind: i32, start: i32, end: i32): i32 {
  let a: CstArena = changetype<CstArena>(arenaPtr);
  if (a.nodeCount >= a.nodeCap) {
    let newCap: i32 = a.nodeCap * 2;
    let newBuf: usize = alloc(newCap * CST_NODE_SIZE);
    let totalBytes: i32 = a.nodeCount * CST_NODE_SIZE;
    let i: i32 = 0;
    while (i < totalBytes) {
      store<u8>(newBuf + (i as usize), load<u8>(a.nodesPtr + (i as usize)));
      i += 1;
    }
    a.nodesPtr = newBuf;
    a.nodeCap = newCap;
  }
  let id: i32 = a.nodeCount;
  a.nodeCount += 1;
  let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, id));
  n.kind = kind;
  n.start = start;
  n.end = end;
  n.firstChild = -1;
  n.lastChild = -1;
  n.nextSibling = -1;
  n.fieldId = -1;
  return id;
}

@unsafe
export function cstSetField(arenaPtr: usize, id: i32, fieldId: i32): void {
  if (id < 0) return;
  changetype<CstNode>(cstNodePtr(arenaPtr, id)).fieldId = fieldId;
}

@unsafe
export function cstChildByField(arenaPtr: usize, parentId: i32, fieldId: i32): i32 {
  if (parentId < 0) return -1;
  let c: i32 = changetype<CstNode>(cstNodePtr(arenaPtr, parentId)).firstChild;
  while (c >= 0) {
    let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, c));
    if (cn.fieldId == fieldId) return c;
    c = cn.nextSibling;
  }
  return -1;
}

@unsafe
export function cstDetachCopy(arenaPtr: usize, childId: i32): i32 {
  if (childId < 0) return -1;
  let orig: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, childId));
  let copyId: i32 = cstNewNode(arenaPtr, orig.kind, orig.start, orig.end);
  let origAgain: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, childId));
  let c: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, copyId));
  c.firstChild = origAgain.firstChild;
  c.lastChild = origAgain.lastChild;
  c.fieldId = origAgain.fieldId;
  c.nextSibling = -1;
  return copyId;
}

@unsafe
export function cstAddChild(arenaPtr: usize, parentId: i32, childId: i32): void {
  if (parentId < 0 || childId < 0) return;
  let p: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, parentId));
  let c: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, childId));
  if (p.firstChild < 0) {
    p.firstChild = childId;
    p.lastChild = childId;
  } else {
    let last: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, p.lastChild));
    last.nextSibling = childId;
    p.lastChild = childId;
  }
  if (c.start >= 0 && (p.start < 0 || c.start < p.start)) p.start = c.start;
  if (c.end > p.end) p.end = c.end;
}

@unsafe
export function cstSpliceOrAdd(
  arenaPtr: usize,
  parentId: i32,
  childId: i32,
  copyChildren: bool,
  overrideFieldId: i32
): void {
  if (parentId < 0 || childId < 0) return;
  let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, childId));
  if (cn.kind == CST_ANON_LIST) {
    let effField: i32 = overrideFieldId >= 0 ? overrideFieldId : cn.fieldId;
    let first: i32 = cn.firstChild;
    let last: i32 = cn.lastChild;
    if (first < 0) return;
    if (!copyChildren && effField < 0) {
      let p: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, parentId));
      if (p.firstChild < 0) {
        p.firstChild = first;
        p.lastChild = last;
      } else {
        changetype<CstNode>(cstNodePtr(arenaPtr, p.lastChild)).nextSibling = first;
        p.lastChild = last;
      }
      changetype<CstNode>(cstNodePtr(arenaPtr, last)).nextSibling = -1;
      if (cn.start >= 0 && (p.start < 0 || cn.start < p.start)) p.start = cn.start;
      if (cn.end > p.end) p.end = cn.end;
      return;
    }
    let sub: i32 = first;
    while (sub >= 0) {
      let nextSub: i32 = changetype<CstNode>(cstNodePtr(arenaPtr, sub)).nextSibling;
      let ins: i32 = copyChildren ? cstDetachCopy(arenaPtr, sub) : sub;
      if (!copyChildren) changetype<CstNode>(cstNodePtr(arenaPtr, ins)).nextSibling = -1;
      if (effField >= 0 && changetype<CstNode>(cstNodePtr(arenaPtr, ins)).fieldId < 0) {
        cstSetField(arenaPtr, ins, effField);
      }
      cstAddChild(arenaPtr, parentId, ins);
      if (sub == last) break;
      sub = nextSub;
    }
    return;
  }
  let ins: i32 = copyChildren ? cstDetachCopy(arenaPtr, childId) : childId;
  if (!copyChildren) changetype<CstNode>(cstNodePtr(arenaPtr, ins)).nextSibling = -1;
  if (overrideFieldId >= 0 && changetype<CstNode>(cstNodePtr(arenaPtr, ins)).fieldId < 0) {
    cstSetField(arenaPtr, ins, overrideFieldId);
  }
  cstAddChild(arenaPtr, parentId, ins);
}

@unsafe
export function cstKind(arenaPtr: usize, id: i32): i32 {
  return changetype<CstNode>(cstNodePtr(arenaPtr, id)).kind;
}

@unsafe
export function cstChildCount(arenaPtr: usize, id: i32): i32 {
  let count: i32 = 0;
  let c: i32 = changetype<CstNode>(cstNodePtr(arenaPtr, id)).firstChild;
  while (c >= 0) {
    count += 1;
    c = changetype<CstNode>(cstNodePtr(arenaPtr, c)).nextSibling;
  }
  return count;
}

@unsafe
export function cstTextEq(arenaPtr: usize, id: i32, litPtr: usize, litLen: i32): bool {
  let a: CstArena = changetype<CstArena>(arenaPtr);
  let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, id));
  let len: i32 = n.end - n.start;
  if (len != litLen) return false;
  let i: i32 = 0;
  while (i < len) {
    if (load<u8>(a.srcPtr + ((n.start + i) as usize)) != load<u8>(litPtr + (i as usize))) {
      return false;
    }
    i += 1;
  }
  return true;
}

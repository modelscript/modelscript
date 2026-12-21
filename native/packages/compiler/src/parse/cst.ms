// SPDX-License-Identifier: AGPL-3.0-or-later
// Linear-memory concrete syntax tree arena (`CstArena`, `CstNode`).
import { alloc, scratchAllocPool } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";

export struct CstNode {
  kind: i32;
  start: i32;
  end: i32;
  firstChild: i32;
  lastChild: i32;
  nextSibling: i32;
  fieldId: i32;
}

export const CST_NODE_SIZE: i32 = 28;
export const CST_ERROR: i32 = -99;
export const CST_ANON_LIST: i32 = -98;

export class CstArena {
  nodesPtr: usize;
  nodeCount: i32;
  nodeCap: i32;
  srcPtr: usize;
  srcLen: i32;
  usePool1: bool;

  constructor(srcPtr: usize, srcLen: i32, initCap: i32) {
    this.usePool1 = false;
    this.nodeCount = 0;
    this.srcPtr = srcPtr;
    this.srcLen = srcLen;
    if (initCap == 0) {
      this.nodesPtr = 0;
      this.nodeCap = 0;
      return;
    }
    let cap = initCap if initCap > 16 else 64;
    this.nodesPtr = alloc(cap * CST_NODE_SIZE);
    this.nodeCap = cap;
  }

  @alloc(ManualScratch)
  static createPool1(srcPtr: usize, srcLen: i32, initCap: i32): CstArena {
    let a = new CstArena(srcPtr, srcLen, 0);
    let cap = initCap if initCap > 16 else 64;
    a.usePool1 = true;
    a.nodesPtr = scratchAllocPool(1, (cap * CST_NODE_SIZE) as usize);
    a.nodeCap = cap;
    return a;
  }

  reset(srcPtr: usize, srcLen: i32): void {
    this.nodeCount = 0;
    this.srcPtr = srcPtr;
    this.srcLen = srcLen;
  }

  nodePtr(id: i32): usize {
    return this.nodesPtr + ((id * CST_NODE_SIZE) as usize);
  }

  @alloc(ManualScratch)
  growNodes(): void {
    let newCap = (this.nodeCap * 2) if this.nodeCap > 0 else 64;
    let newBuf = scratchAllocPool(1, (newCap * CST_NODE_SIZE) as usize) if this.usePool1 else alloc((newCap * CST_NODE_SIZE) as usize);
    if (this.nodeCount > 0 && this.nodesPtr != 0) {
      copyBytes(newBuf, this.nodesPtr, this.nodeCount * CST_NODE_SIZE);
    }
    this.nodesPtr = newBuf;
    this.nodeCap = newCap;
  }

  newNode(kind: i32, start: i32, end: i32): i32 {
    if (this.nodeCount >= this.nodeCap) {
      this.growNodes();
    }
    let id = this.nodeCount;
    this.nodeCount += 1;
    let n = this.nodePtr(id) as CstNode;
    n.kind = kind;
    n.start = start;
    n.end = end;
    n.firstChild = -1;
    n.lastChild = -1;
    n.nextSibling = -1;
    n.fieldId = -1;
    return id;
  }

  setField(id: i32, fieldId: i32): void {
    if (id < 0) return;
    (this.nodePtr(id) as CstNode).fieldId = fieldId;
  }

  detachCopy(childId: i32): i32 {
    if (childId < 0) return -1;
    let orig = this.nodePtr(childId) as CstNode;
    let copyId = this.newNode(orig.kind, orig.start, orig.end);
    let origAgain = this.nodePtr(childId) as CstNode;
    let c = this.nodePtr(copyId) as CstNode;
    c.firstChild = origAgain.firstChild;
    c.lastChild = origAgain.lastChild;
    c.fieldId = origAgain.fieldId;
    c.nextSibling = -1;
    return copyId;
  }

  addChild(parentId: i32, childId: i32): void {
    if (parentId < 0 || childId < 0) return;
    let p = this.nodePtr(parentId) as CstNode;
    let c = this.nodePtr(childId) as CstNode;
    if (p.firstChild < 0) {
      p.firstChild = childId;
      p.lastChild = childId;
    } else {
      let last = this.nodePtr(p.lastChild) as CstNode;
      last.nextSibling = childId;
      p.lastChild = childId;
    }
    if (c.start >= 0 && (p.start < 0 || c.start < p.start)) p.start = c.start;
    if (c.end > p.end) p.end = c.end;
  }

  spliceOrAdd(parentId: i32, childId: i32, copyChildren: bool, overrideFieldId: i32): void {
    if (parentId < 0 || childId < 0) return;
    let cn = this.nodePtr(childId) as CstNode;
    if (cn.kind == CST_ANON_LIST) {
      let effField = overrideFieldId if overrideFieldId >= 0 else cn.fieldId;
      let first = cn.firstChild;
      let last = cn.lastChild;
      if (first < 0) return;
      if (!copyChildren && effField < 0) {
        let p = this.nodePtr(parentId) as CstNode;
        if (p.firstChild < 0) {
          p.firstChild = first;
          p.lastChild = last;
        } else {
          (this.nodePtr(p.lastChild) as CstNode).nextSibling = first;
          p.lastChild = last;
        }
        (this.nodePtr(last) as CstNode).nextSibling = -1;
        if (cn.start >= 0 && (p.start < 0 || cn.start < p.start)) p.start = cn.start;
        if (cn.end > p.end) p.end = cn.end;
        return;
      }
      let sub = first;
      while (sub >= 0) {
        let nextSub = (this.nodePtr(sub) as CstNode).nextSibling;
        let ins = this.detachCopy(sub) if copyChildren else sub;
        if (!copyChildren) (this.nodePtr(ins) as CstNode).nextSibling = -1;
        if (effField >= 0 && (this.nodePtr(ins) as CstNode).fieldId < 0) {
          this.setField(ins, effField);
        }
        this.addChild(parentId, ins);
        if (sub == last) break;
        sub = nextSub;
      }
      return;
    }
    let ins = this.detachCopy(childId) if copyChildren else childId;
    if (!copyChildren) (this.nodePtr(ins) as CstNode).nextSibling = -1;
    if (overrideFieldId >= 0 && (this.nodePtr(ins) as CstNode).fieldId < 0) {
      this.setField(ins, overrideFieldId);
    }
    this.addChild(parentId, ins);
  }

  kind(id: i32): i32 {
    return (this.nodePtr(id) as CstNode).kind;
  }

  childCount(id: i32): i32 {
    let count = 0;
    let c = (this.nodePtr(id) as CstNode).firstChild;
    while (c >= 0) {
      count += 1;
      c = (this.nodePtr(c) as CstNode).nextSibling;
    }
    return count;
  }
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Linear-memory concrete syntax tree arena (`CstArena`, `CstNode`).
import { ScratchGuard, alloc, scratchAlloc, scratchAllocPool } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";

export struct TextEdit {
  startByte: i32;
  oldEndByte: i32;
  newEndByte: i32;
}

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

// Compact side-array metadata for syntax error nodes (keeps `CST_NODE_SIZE == 28` invariant).
export struct CstErrorMeta {
  errNodeId: i32;
  errStart: i32;
  errEnd: i32;
  foundTokId: i32;
  parserState: i32;
  recoveryKind: i32;
  expectedCount: i32;
  expTok0: i32;
  expTok1: i32;
  expTok2: i32;
  expTok3: i32;
}

export class CstArena {
  nodesPtr: usize;
  nodeCount: i32;
  nodeCap: i32;
  srcPtr: usize;
  srcLen: i32;
  usePool1: bool;
  errMetaPtr: usize;
  errMetaCount: i32;
  errMetaCap: i32;

  constructor(srcPtr: usize, srcLen: i32, initCap: i32) {
    this.usePool1 = false;
    this.nodeCount = 0;
    this.srcPtr = srcPtr;
    this.srcLen = srcLen;
    this.errMetaPtr = 0;
    this.errMetaCount = 0;
    this.errMetaCap = 0;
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
    this.errMetaCount = 0;
  }

  @alloc(ManualScratch)
  recordErrorMeta(
    errNodeId: i32,
    errStart: i32,
    errEnd: i32,
    foundTokId: i32,
    parserState: i32,
    recoveryKind: i32,
    exp0: i32,
    exp1: i32,
    exp2: i32,
    exp3: i32,
    expCount: i32
  ): void {
    // Update in-place if identical (errNodeId >= 0) or (errStart, errEnd) span already exists.
    let mSz = sizeof(CstErrorMeta) as usize;
    for (let i = 0; i < this.errMetaCount; i += 1) {
      let existing = (this.errMetaPtr + (i as usize) * mSz) as CstErrorMeta;
      if (
        (errNodeId >= 0 && existing.errNodeId == errNodeId) ||
        (existing.errStart == errStart && existing.errEnd == errEnd && existing.foundTokId == foundTokId)
      ) {
        if (errNodeId >= 0) existing.errNodeId = errNodeId;
        existing.parserState = parserState;
        existing.recoveryKind = recoveryKind;
        if (expCount > 0) {
          existing.expectedCount = expCount;
          existing.expTok0 = exp0;
          existing.expTok1 = exp1;
          existing.expTok2 = exp2;
          existing.expTok3 = exp3;
        }
        return;
      }
    }
    if (this.errMetaCount >= this.errMetaCap) {
      let newCap = (this.errMetaCap * 2) if this.errMetaCap > 0 else 8;
      let newBytes = (newCap as usize) * mSz;
      let newBuf = scratchAllocPool(1, newBytes) if this.usePool1 else alloc(newBytes);
      if (this.errMetaCount > 0 && this.errMetaPtr != 0) {
        copyBytes(newBuf, this.errMetaPtr, (this.errMetaCount as usize) * mSz);
      }
      this.errMetaPtr = newBuf;
      this.errMetaCap = newCap;
    }
    let idx = this.errMetaCount;
    this.errMetaCount = idx + 1;
    let m = (this.errMetaPtr + (idx as usize) * mSz) as CstErrorMeta;
    m.errNodeId = errNodeId;
    m.errStart = errStart;
    m.errEnd = errEnd;
    m.foundTokId = foundTokId;
    m.parserState = parserState;
    m.recoveryKind = recoveryKind;
    m.expectedCount = expCount;
    m.expTok0 = exp0;
    m.expTok1 = exp1;
    m.expTok2 = exp2;
    m.expTok3 = exp3;
  }

  findErrorMeta(errNodeId: i32): usize {
    if (this.errMetaPtr == 0 || this.errMetaCount <= 0 || errNodeId < 0) return 0;
    let mSz = sizeof(CstErrorMeta) as usize;
    for (let i = 0; i < this.errMetaCount; i += 1) {
      let m = (this.errMetaPtr + (i as usize) * mSz) as CstErrorMeta;
      if (m.errNodeId == errNodeId) return m as usize;
    }
    return 0;
  }

  findErrorMetaBySpan(errStart: i32, errEnd: i32): usize {
    if (this.errMetaPtr == 0 || this.errMetaCount <= 0) return 0;
    let mSz = sizeof(CstErrorMeta) as usize;
    // Prefer exact (start, end) match scanning backwards (most recent recovery attempt first).
    for (let i = this.errMetaCount - 1; i >= 0; i -= 1) {
      let m = (this.errMetaPtr + (i as usize) * mSz) as CstErrorMeta;
      if (m.errStart == errStart && m.errEnd == errEnd) return m as usize;
    }
    // Fallback: match by start offset.
    for (let i = this.errMetaCount - 1; i >= 0; i -= 1) {
      let m = (this.errMetaPtr + (i as usize) * mSz) as CstErrorMeta;
      if (m.errStart == errStart) return m as usize;
    }
    // Fallback: EOF error spans (glr.ms rewrites EOF span to previous token before trailing whitespace/newline).
    let tailLimit = this.srcLen - 2;
    if (tailLimit < 0) tailLimit = 0;
    if (errEnd >= tailLimit) {
      for (let i = this.errMetaCount - 1; i >= 0; i -= 1) {
        let m = (this.errMetaPtr + (i as usize) * mSz) as CstErrorMeta;
        if (m.foundTokId == 0) return m as usize;
      }
    }
    return 0;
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

  // Dirty-flag encoding inside `fieldId` keeps `CST_NODE_SIZE == 28`:
  //   clean unset: -1   | clean set:  >= 0
  //   dirty unset: -2   | dirty set:  -(fieldId + 3)  (<= -3)
  isDirty(id: i32): bool {
    if (id < 0 || id >= this.nodeCount) return false;
    return (this.nodePtr(id) as CstNode).fieldId <= -2;
  }

  fieldOf(id: i32): i32 {
    if (id < 0 || id >= this.nodeCount) return -1;
    let f = (this.nodePtr(id) as CstNode).fieldId;
    if (f == -1 || f == -2) return -1;
    if (f < -2) return -(f + 3);
    return f;
  }

  markDirty(id: i32): void {
    if (id < 0 || id >= this.nodeCount) return;
    let n = this.nodePtr(id) as CstNode;
    let f = n.fieldId;
    if (f <= -2) return;
    if (f == -1) n.fieldId = -2;
    else n.fieldId = -(f + 3);
  }

  clearDirty(id: i32): void {
    if (id < 0 || id >= this.nodeCount) return;
    let n = this.nodePtr(id) as CstNode;
    let f = n.fieldId;
    if (f == -2) n.fieldId = -1;
    else if (f < -2) n.fieldId = -(f + 3);
  }

  applyEdit(edit: TextEdit): void {
    let s = edit.startByte if edit.startByte >= 0 else 0;
    let oe = edit.oldEndByte if edit.oldEndByte >= s else s;
    let ne = edit.newEndByte if edit.newEndByte >= s else s;
    let delta = ne - oe;
    let nextLen = this.srcLen + delta;
    this.srcLen = nextLen if nextLen >= 0 else 0;

    let cnt = this.nodeCount;
    for (let i = 0; i < cnt; i += 1) {
      let n = this.nodePtr(i) as CstNode;
      if (n.start < 0 || n.end < 0) continue;
      if (n.end < s) {
        continue;
      }
      if (n.start > oe) {
        n.start += delta;
        n.end += delta;
        continue;
      }
      this.markDirty(i);
      if (n.start >= oe) {
        n.start += delta;
      } else if (n.start > s) {
        n.start = s;
      }
      if (n.end >= oe) {
        n.end += delta;
      } else if (n.end < ne) {
        n.end = ne;
      }
      if (n.end < n.start) {
        n.end = n.start;
      }
    }
  }

  @alloc(ManualScratch)
  shiftSubtree(rootId: i32, delta: i32): void {
    if (delta == 0 || rootId < 0 || rootId >= this.nodeCount) return;
    let _scGuard = new ScratchGuard(0);
    let cap = 64;
    let stack = scratchAlloc((cap * 4) as usize) as i32*;
    let sp = 0;
    stack[sp] = rootId;
    sp += 1;
    while (sp > 0) {
      sp -= 1;
      let id = stack[sp];
      let n = this.nodePtr(id) as CstNode;
      if (n.start >= 0) n.start += delta;
      if (n.end >= 0) n.end += delta;
      let c = n.firstChild;
      while (c >= 0 && c < this.nodeCount) {
        if (sp >= cap) {
          let newCap = cap * 2;
          let nextStack = scratchAlloc((newCap * 4) as usize) as i32*;
          copyBytes(nextStack as usize, stack as usize, (sp * 4) as usize);
          stack = nextStack;
          cap = newCap;
        }
        stack[sp] = c;
        sp += 1;
        c = (this.nodePtr(c) as CstNode).nextSibling;
      }
    }
  }

  @alloc(ManualScratch)
  compact(rootId: i32): i32 {
    let cnt = this.nodeCount;
    if (rootId < 0 || rootId >= cnt || cnt <= 0 || this.nodesPtr == 0) {
      return 0;
    }
    let _scGuard = new ScratchGuard(0);
    let remap = scratchAlloc((cnt * 4) as usize) as i32*;
    let queue = scratchAlloc((cnt * 4) as usize) as i32*;
    for (let i = 0; i < cnt; i += 1) {
      remap[i] = -1;
    }
    let qHead = 0;
    let qTail = 0;
    remap[rootId] = 0;
    queue[qTail] = rootId;
    qTail += 1;

    while (qHead < qTail) {
      let oldId = queue[qHead];
      qHead += 1;
      let c = (this.nodePtr(oldId) as CstNode).firstChild;
      while (c >= 0 && c < cnt) {
        if (remap[c] < 0) {
          remap[c] = qTail;
          queue[qTail] = c;
          qTail += 1;
        }
        c = (this.nodePtr(c) as CstNode).nextSibling;
      }
    }

    let newCount = qTail;
    let byteSize = (newCount * CST_NODE_SIZE) as usize;
    let newBuf = scratchAllocPool(1, byteSize) if this.usePool1 else alloc(byteSize);
    let oldBase = this.nodesPtr;

    for (let nid = 0; nid < newCount; nid += 1) {
      let oid = queue[nid];
      let src = (oldBase + ((oid * CST_NODE_SIZE) as usize)) as CstNode;
      let dst = (newBuf + ((nid * CST_NODE_SIZE) as usize)) as CstNode;
      dst.kind = src.kind;
      dst.start = src.start;
      dst.end = src.end;
      dst.firstChild = remap[src.firstChild] if (src.firstChild >= 0 && src.firstChild < cnt) else -1;
      dst.lastChild = remap[src.lastChild] if (src.lastChild >= 0 && src.lastChild < cnt) else -1;
      dst.nextSibling = -1 if nid == 0 else (remap[src.nextSibling] if (src.nextSibling >= 0 && src.nextSibling < cnt) else -1);
      dst.fieldId = src.fieldId;
    }

    this.nodesPtr = newBuf;
    this.nodeCount = newCount;
    this.nodeCap = newCount;
    if (this.errMetaPtr != 0 && this.errMetaCount > 0) {
      let mSz = sizeof(CstErrorMeta) as usize;
      for (let ei = 0; ei < this.errMetaCount; ei += 1) {
        let em = (this.errMetaPtr + (ei as usize) * mSz) as CstErrorMeta;
        if (em.errNodeId >= 0 && em.errNodeId < cnt) {
          em.errNodeId = remap[em.errNodeId];
        }
      }
    }
    return 0;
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

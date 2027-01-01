// SPDX-License-Identifier: AGPL-3.0-or-later
// Linear-memory concrete syntax tree arena (`CstArena`, `CstNode`).
// Packed 20 B `CstNode` (relative spans for O(1) zero-mutation post-edit reuse):
//   word 0 bits  0..15: kind: i16 (signed)
//   word 0 bits 16..25: fieldId: u10 (1023 = none)
//   word 0 bits 26..31: flags (DIRTY, HAS_ERROR, IS_LEAF, TAINTED, IS_ANON_LIST, REUSED)
//   word 1: padLen: i32  (leading gap bytes relative to prev sibling end, parent start for first child, or byte 0 for root)
//   word 2: byteLen: i32 (exact node byte span length; end = start + byteLen; < 0 means unset/empty span)
//   word 3: firstChild: i32
//   word 4: nextSibling: i32
import { ScratchGuard, alloc, scratchAlloc, scratchAllocPool } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";

export struct TextEdit {
  startByte: i32;
  oldEndByte: i32;
  newEndByte: i32;
}

export struct CstNode {
  kind: i16;          // word 0 bits  0..15 (signed)
  fieldFlags: u16;    // word 0 bits 16..31 (bits 0..9 = fieldId u10, bits 10..15 = 6 flags)
  padLen: i32;        // word 1: leading gap bytes relative to predecessor end
  byteLen: i32;       // word 2: node byte span length (< 0 = unset span)
  firstChild: i32;    // word 3
  nextSibling: i32;   // word 4
}

export const CST_NODE_SIZE: i32 = 20;
export const CST_ERROR: i32 = -99;
export const CST_ANON_LIST: i32 = -98;

// Packed header constants (word 0 layout).
export const CST_FIELD_NONE: i32 = 1023;
export const CST_FIELD_MASK: i32 = 0x3ff;
export const CST_FIELD_SHIFT: i32 = 16;

// Full word-0 flag bitmasks (bits 26..31).
export const CST_FLAG_DIRTY: i32 = 1 << 26;
export const CST_FLAG_HAS_ERROR: i32 = 1 << 27;
export const CST_FLAG_IS_LEAF: i32 = 1 << 28;
export const CST_FLAG_TAINTED: i32 = 1 << 29;
export const CST_FLAG_IS_ANON_LIST: i32 = 1 << 30;
export const CST_FLAG_REUSED: i32 = 1 << 31;
export const CST_FLAGS_MASK: i32 = 0xfc000000;
export const CST_SEMANTIC_FLAGS_MASK: i32 = CST_FLAG_HAS_ERROR | CST_FLAG_IS_LEAF | CST_FLAG_IS_ANON_LIST;

// `fieldFlags: u16` flag bitmasks (bits 10..15 of fieldFlags == bits 26..31 of word 0).
export const CST_FF_DIRTY: i32 = 1 << 10;
export const CST_FF_HAS_ERROR: i32 = 1 << 11;
export const CST_FF_IS_LEAF: i32 = 1 << 12;
export const CST_FF_TAINTED: i32 = 1 << 13;
export const CST_FF_IS_ANON_LIST: i32 = 1 << 14;
export const CST_FF_REUSED: i32 = 1 << 15;
export const CST_FF_FLAGS_MASK: i32 = 0xfc00;

// Packed LR parser entry metadata per node (`lrMetaPtr: u32*`, opt-in only):
//   bits  0..15: startState: u16
//   bits 16..23: envHash: u8
//   bits 24..31: lookahead: u8 (0xff = unknown / >= 255)
export const CST_LR_META_NONE: u32 = 0xffffffff as u32;

const CST_FNV_OFFSET_64: u64 = 0xcbf29ce484222325 as u64;
const CST_FNV_PRIME_64: u64 = 0x100000001b3 as u64;

@inline
export function cstPackHeader(kind: i32, fieldId: i32, flags: i32): i32 {
  let effField = fieldId if (fieldId >= 0 && fieldId < CST_FIELD_NONE) else CST_FIELD_NONE;
  return (kind & 0xffff) | ((effField & CST_FIELD_MASK) << CST_FIELD_SHIFT) | (flags & CST_FLAGS_MASK);
}

@inline
export function cstNodeKind(n: CstNode): i32 {
  return n.kind as i32;
}

@inline
export function cstPtrKind(p: usize): i32 {
  unsafe { return (p as i16*)[0] as i32; }
}

@inline
export function cstNodeFieldId(n: CstNode): i32 {
  let f = (n.fieldFlags as i32) & CST_FIELD_MASK;
  return -1 if f == CST_FIELD_NONE else f;
}

@inline
export function cstPtrFieldId(p: usize): i32 {
  unsafe {
    let f = ((p as u16*)[1] as i32) & CST_FIELD_MASK;
    return -1 if f == CST_FIELD_NONE else f;
  }
}

@inline
export function cstNodeSetFieldId(p: usize, fieldId: i32): void {
  let effField = fieldId if (fieldId >= 0 && fieldId < CST_FIELD_NONE) else CST_FIELD_NONE;
  unsafe {
    let n = p as CstNode;
    let keptFlags = (n.fieldFlags as i32) & CST_FF_FLAGS_MASK;
    n.fieldFlags = (keptFlags | (effField & CST_FIELD_MASK)) as u16;
  }
}

@inline
export function cstNodeFlags(n: CstNode): i32 {
  return ((n.fieldFlags as i32) & CST_FF_FLAGS_MASK) << CST_FIELD_SHIFT;
}

@inline
export function cstNodeSetFlags(p: usize, flags: i32): void {
  unsafe {
    let n = p as CstNode;
    let keptField = (n.fieldFlags as i32) & CST_FIELD_MASK;
    let ff = (flags >> CST_FIELD_SHIFT) & CST_FF_FLAGS_MASK;
    n.fieldFlags = (keptField | ff) as u16;
  }
}

@inline
export function cstNodeOrFlags(p: usize, flags: i32): void {
  let ff = (flags >> CST_FIELD_SHIFT) & CST_FF_FLAGS_MASK;
  unsafe {
    let n = p as CstNode;
    n.fieldFlags = ((n.fieldFlags as i32) | ff) as u16;
  }
}

@inline
export function cstNodeClearFlags(p: usize, flags: i32): void {
  let ff = (flags >> CST_FIELD_SHIFT) & CST_FF_FLAGS_MASK;
  unsafe {
    let n = p as CstNode;
    n.fieldFlags = ((n.fieldFlags as i32) & (~ff)) as u16;
  }
}

@inline
export function cstNodeHasError(n: CstNode): bool {
  return ((n.fieldFlags as i32) & CST_FF_HAS_ERROR) != 0;
}

@inline
export function cstPtrHasError(p: usize): bool {
  unsafe { return (((p as u16*)[1] as i32) & CST_FF_HAS_ERROR) != 0; }
}

@inline
export function cstPtrIsDirty(p: usize): bool {
  unsafe { return (((p as u16*)[1] as i32) & CST_FF_DIRTY) != 0; }
}

@inline
export function cstNodeSetHasError(p: usize, v: bool): void {
  unsafe {
    let n = p as CstNode;
    if (v) n.fieldFlags = ((n.fieldFlags as i32) | CST_FF_HAS_ERROR) as u16;
    else n.fieldFlags = ((n.fieldFlags as i32) & (~CST_FF_HAS_ERROR)) as u16;
  }
}

@inline
export function cstNodeIsDirty(n: CstNode): bool {
  return ((n.fieldFlags as i32) & CST_FF_DIRTY) != 0;
}

@inline
export function cstNodeSetDirty(p: usize, v: bool): void {
  unsafe {
    let n = p as CstNode;
    if (v) n.fieldFlags = ((n.fieldFlags as i32) | CST_FF_DIRTY) as u16;
    else n.fieldFlags = ((n.fieldFlags as i32) & (~CST_FF_DIRTY)) as u16;
  }
}

@inline
export function cstNodeIsLeaf(n: CstNode): bool {
  return ((n.fieldFlags as i32) & CST_FF_IS_LEAF) != 0;
}

@inline
export function cstNodeSetIsLeaf(p: usize, v: bool): void {
  unsafe {
    let n = p as CstNode;
    if (v) n.fieldFlags = ((n.fieldFlags as i32) | CST_FF_IS_LEAF) as u16;
    else n.fieldFlags = ((n.fieldFlags as i32) & (~CST_FF_IS_LEAF)) as u16;
  }
}

@inline
export function cstNodeIsTainted(n: CstNode): bool {
  return ((n.fieldFlags as i32) & CST_FF_TAINTED) != 0;
}

@inline
export function cstNodeSetTainted(p: usize, v: bool): void {
  unsafe {
    let n = p as CstNode;
    if (v) n.fieldFlags = ((n.fieldFlags as i32) | CST_FF_TAINTED) as u16;
    else n.fieldFlags = ((n.fieldFlags as i32) & (~CST_FF_TAINTED)) as u16;
  }
}

@inline
export function cstNodeIsAnonList(n: CstNode): bool {
  return ((n.fieldFlags as i32) & CST_FF_IS_ANON_LIST) != 0;
}

@inline
export function cstNodeHasSpan(n: CstNode): bool {
  return n.byteLen >= 0;
}

@inline
export function cstNodeByteLen(n: CstNode): i32 {
  return n.byteLen if n.byteLen >= 0 else 0;
}

@inline
export function cstNodeIsReused(n: CstNode): bool {
  return ((n.fieldFlags as i32) & CST_FF_REUSED) != 0;
}

@inline
export function cstNodeSetReused(p: usize, v: bool): void {
  unsafe {
    let n = p as CstNode;
    if (v) n.fieldFlags = ((n.fieldFlags as i32) | CST_FF_REUSED) as u16;
    else n.fieldFlags = ((n.fieldFlags as i32) & (~CST_FF_REUSED)) as u16;
  }
}

@inline
export function cstPackLrMeta(startState: i32, envHash: i32, lookahead: i32): u32 {
  let la = lookahead if (lookahead >= 0 && lookahead < 255) else 255;
  return (((startState & 0xffff) | ((envHash & 0xff) << 16) | ((la & 0xff) << 24)) as u32);
}

@inline
export function cstLrMetaStartState(lrMeta: u32): i32 {
  return ((lrMeta as i32) & 0xffff);
}

@inline
export function cstLrMetaEnvHash(lrMeta: u32): i32 {
  return (((lrMeta as i32) >> 16) & 0xff);
}

@inline
export function cstLrMetaLookahead(lrMeta: u32): i32 {
  return (((lrMeta as i32) >> 24) & 0xff);
}

@inline
function cstFnvMixByte(h: u64, b: i32): u64 {
  return (h ^ ((b & 0xff) as u64)) * CST_FNV_PRIME_64;
}

@inline
function cstFnvMixI32(h: u64, v: i32): u64 {
  let x = cstFnvMixByte(h, v);
  x = cstFnvMixByte(x, v >> 8);
  x = cstFnvMixByte(x, v >> 16);
  return cstFnvMixByte(x, v >> 24);
}

@inline
function cstFnvMixU64(h: u64, v: u64): u64 {
  let x = cstFnvMixI32(h, v as i32);
  return cstFnvMixI32(x, (v >> 32) as i32);
}

// Compact side-array metadata for syntax error nodes (keeps `CST_NODE_SIZE == 20` invariant).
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
  // First 5 fields MUST stay aligned with `WsCstArenaView` in `@modelscript/query/workspace-index`.
  nodesPtr: usize;
  nodeCount: i32;
  nodeCap: i32;
  srcPtr: usize;
  srcLen: i32;
  usePool1: bool;
  errMetaPtr: usize;
  errMetaCount: i32;
  errMetaCap: i32;
  // Ping-pong double-buffer for leak-free `compact()`.
  altNodesPtr: usize;
  altNodeCap: i32;
  // Opt-in incremental side arrays (NEVER allocated in Pool-1 batch mode; 0 B overhead).
  merklePtr: usize;     // u64* per node
  lrMetaPtr: usize;     // u32* per node
  metaCap: i32;
  altMerklePtr: usize;
  altLrMetaPtr: usize;
  altMetaCap: i32;
  lastRootId: i32;
  lastEditMutations: i32;

  constructor(srcPtr: usize, srcLen: i32, initCap: i32) {
    this.usePool1 = false;
    this.nodeCount = 0;
    this.srcPtr = srcPtr;
    this.srcLen = srcLen;
    this.errMetaPtr = 0;
    this.errMetaCount = 0;
    this.errMetaCap = 0;
    this.altNodesPtr = 0;
    this.altNodeCap = 0;
    this.merklePtr = 0;
    this.lrMetaPtr = 0;
    this.metaCap = 0;
    this.altMerklePtr = 0;
    this.altLrMetaPtr = 0;
    this.altMetaCap = 0;
    this.lastRootId = -1;
    this.lastEditMutations = 0;
    if (initCap == 0) {
      this.nodesPtr = 0;
      this.nodeCap = 0;
      return;
    }
    let cap = initCap if initCap > 16 else 64;
    this.nodesPtr = alloc((cap * CST_NODE_SIZE) as usize);
    this.nodeCap = cap;
  }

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

  // Opt-in 64-bit Merkle + 32-bit LR metadata side arrays for LSP/incremental mode.
  // Batch/Pool-1 arenas never call this (0 B overhead).
  enableIncrementalMeta(): void {
    if (this.merklePtr != 0) return;
    let cap = this.nodeCap if this.nodeCap > 16 else 64;
    let mBytes = (cap as usize) * 8usize;
    let lBytes = (cap as usize) * 4usize;
    let mBuf = scratchAllocPool(1, mBytes) if this.usePool1 else alloc(mBytes);
    let lBuf = scratchAllocPool(1, lBytes) if this.usePool1 else alloc(lBytes);
    unsafe {
      let mp = mBuf as u64*;
      let lp = lBuf as u32*;
      for (let i = 0; i < cap; i += 1) {
        mp[i] = 0 as u64;
        lp[i] = CST_LR_META_NONE;
      }
    }
    this.merklePtr = mBuf;
    this.lrMetaPtr = lBuf;
    this.metaCap = cap;
  }

  hasIncrementalMeta(): bool {
    return this.merklePtr != 0;
  }

  ensureMetaCap(minCap: i32): void {
    if (this.merklePtr == 0 || minCap <= this.metaCap) return;
    let newCap = this.metaCap if this.metaCap > 0 else 64;
    while (newCap < minCap) newCap = newCap * 2;
    let mBytes = (newCap as usize) * 8usize;
    let lBytes = (newCap as usize) * 4usize;
    let newM = scratchAllocPool(1, mBytes) if this.usePool1 else alloc(mBytes);
    let newL = scratchAllocPool(1, lBytes) if this.usePool1 else alloc(lBytes);
    let copyCnt = this.nodeCount if this.nodeCount <= this.metaCap else this.metaCap;
    if (copyCnt > 0) {
      copyBytes(newM, this.merklePtr, (copyCnt as usize) * 8usize);
      copyBytes(newL, this.lrMetaPtr, (copyCnt as usize) * 4usize);
    }
    unsafe {
      let mp = newM as u64*;
      let lp = newL as u32*;
      for (let i = copyCnt; i < newCap; i += 1) {
        mp[i] = 0 as u64;
        lp[i] = CST_LR_META_NONE;
      }
    }
    this.merklePtr = newM;
    this.lrMetaPtr = newL;
    this.metaCap = newCap;
  }

  merkleAt(id: i32): u64 {
    if (this.merklePtr == 0 || id < 0 || id >= this.metaCap) return 0 as u64;
    unsafe {
      return (this.merklePtr as u64*)[id];
    }
  }

  setMerkle(id: i32, hash: u64): void {
    if (this.merklePtr == 0 || id < 0) return;
    if (id >= this.metaCap) this.ensureMetaCap(id + 1);
    unsafe {
      (this.merklePtr as u64*)[id] = hash;
    }
  }

  lrMetaAt(id: i32): u32 {
    if (this.lrMetaPtr == 0 || id < 0 || id >= this.metaCap) return CST_LR_META_NONE;
    unsafe {
      return (this.lrMetaPtr as u32*)[id];
    }
  }

  setLrMeta(id: i32, lrMeta: u32): void {
    if (this.lrMetaPtr == 0 || id < 0) return;
    if (id >= this.metaCap) this.ensureMetaCap(id + 1);
    unsafe {
      (this.lrMetaPtr as u32*)[id] = lrMeta;
    }
  }

  // Compute 64-bit FNV-1a Merkle hash for a leaf node given its absolute start offset.
  computeLeafMerkleAt(id: i32, absStart: i32): u64 {
    if (this.merklePtr == 0 || id < 0 || id >= this.nodeCount) return 0 as u64;
    if (id >= this.metaCap) this.ensureMetaCap(id + 1);
    unsafe { let n = this.nodePtr(id) as CstNode;
    let h = CST_FNV_OFFSET_64;
    h = cstFnvMixI32(h, cstNodeKind(n));
    h = cstFnvMixI32(h, cstNodeFieldId(n));
    h = cstFnvMixI32(h, cstNodeFlags(n) & CST_SEMANTIC_FLAGS_MASK);
    let len = n.byteLen if (absStart >= 0 && n.byteLen >= 0) else 0;
    let s = absStart;
    let e = s + len;
    h = cstFnvMixI32(h, len);
    if (len > 0 && this.srcPtr != 0 && s >= 0 && e <= this.srcLen) {
      unsafe {
        let bp = this.srcPtr as u8*;
        for (let i = s; i < e; i += 1) {
          h = (h ^ (bp[i] as u64)) * CST_FNV_PRIME_64;
        }
      }
    }
    unsafe {
      (this.merklePtr as u64*)[id] = h;
    }
    return h; }
  }

  // Compute 64-bit FNV-1a Merkle hash for an unattached leaf/root node (`padLen == absStart`).
  computeLeafMerkle(id: i32): u64 {
    if (this.merklePtr == 0 || id < 0 || id >= this.nodeCount) return 0 as u64;
    unsafe { let n = this.nodePtr(id) as CstNode;
    return this.computeLeafMerkleAt(id, n.padLen); }
  }

  // Compute 64-bit FNV-1a Merkle hash for an internal node (excludes offsets, raw span length, & trivia).
  computeNodeMerkle(id: i32): u64 {
    if (this.merklePtr == 0 || id < 0 || id >= this.nodeCount) return 0 as u64;
    unsafe { let n = this.nodePtr(id) as CstNode;
    if (n.firstChild < 0) return this.computeLeafMerkle(id);
    if (id >= this.metaCap) this.ensureMetaCap(id + 1);
    let h = CST_FNV_OFFSET_64;
    h = cstFnvMixI32(h, cstNodeKind(n));
    h = cstFnvMixI32(h, cstNodeFieldId(n));
    h = cstFnvMixI32(h, cstNodeFlags(n) & CST_SEMANTIC_FLAGS_MASK);
    let childCnt = 0;
    let c = n.firstChild;
    unsafe {
      let mp = this.merklePtr as u64*;
      while (c >= 0 && c < this.nodeCount) {
        let ch = mp[c] if c < this.metaCap else (0 as u64);
        h = cstFnvMixU64(h, ch);
        childCnt += 1;
        c = (this.nodePtr(c) as CstNode).nextSibling;
      }
      h = cstFnvMixI32(h, childCnt);
      mp[id] = h;
    }
    return h; }
  }

  // Recursively populate Merkle hashes bottom-up for an entire subtree (useful for tests or post-hoc enable).
  computeSubtreeMerkles(rootId: i32): u64 {
    if (this.merklePtr == 0 || rootId < 0 || rootId >= this.nodeCount) return 0 as u64;
    this.ensureMetaCap(this.nodeCount);
    let _scGuard = new ScratchGuard(0);
    let cap = this.nodeCount if this.nodeCount > 64 else 64;
    unsafe { let stack = scratchAlloc((cap as usize) * 4usize) as i32*;
    let order = scratchAlloc((cap as usize) * 4usize) as i32*;
    let absStarts = scratchAlloc((this.nodeCount as usize) * 4usize) as i32*;
    let sp = 0;
    let outLen = 0;
    unsafe {
      for (let initI = 0; initI < this.nodeCount; initI += 1) {
        absStarts[initI] = -1;
      }
      let rootNode = this.nodePtr(rootId) as CstNode;
      absStarts[rootId] = rootNode.padLen if rootNode.byteLen >= 0 else -1;
      stack[sp] = rootId;
      sp += 1;
      while (sp > 0) {
        sp -= 1;
        let id = stack[sp];
        if (outLen < cap) {
          order[outLen] = id;
          outLen += 1;
        }
        let pn = this.nodePtr(id) as CstNode;
        let cur = absStarts[id] if absStarts[id] >= 0 else 0;
        let c = pn.firstChild;
        while (c >= 0 && c < this.nodeCount) {
          let cn = this.nodePtr(c) as CstNode;
          if (cn.byteLen >= 0) {
            let cs = cur + cn.padLen;
            absStarts[c] = cs;
            cur = cs + cn.byteLen;
          } else {
            absStarts[c] = -1;
          }
          if (sp >= cap) {
            let newCap = cap * 2;
            let ns = scratchAlloc((newCap as usize) * 4usize) as i32*;
            let no = scratchAlloc((newCap as usize) * 4usize) as i32*;
            copyBytes(ns as usize, stack as usize, (sp * 4) as usize);
            copyBytes(no as usize, order as usize, (outLen * 4) as usize);
            stack = ns;
            order = no;
            cap = newCap;
          }
          stack[sp] = c;
          sp += 1;
          c = cn.nextSibling;
        }
      }
      for (let i = outLen - 1; i >= 0; i -= 1) {
        let oid = order[i];
        let on = this.nodePtr(oid) as CstNode;
        if (on.firstChild < 0) {
          this.computeLeafMerkleAt(oid, absStarts[oid]);
        } else {
          this.computeNodeMerkle(oid);
        }
      }
      return (this.merklePtr as u64*)[rootId];
    } }
  }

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
      unsafe { let existing = (this.errMetaPtr + (i as usize) * mSz) as CstErrorMeta;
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
      } }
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
    unsafe { let m = (this.errMetaPtr + (idx as usize) * mSz) as CstErrorMeta;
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
    m.expTok3 = exp3; }
  }

  findErrorMeta(errNodeId: i32): usize {
    if (this.errMetaPtr == 0 || this.errMetaCount <= 0 || errNodeId < 0) return 0;
    let mSz = sizeof(CstErrorMeta) as usize;
    for (let i = 0; i < this.errMetaCount; i += 1) {
      unsafe { let m = (this.errMetaPtr + (i as usize) * mSz) as CstErrorMeta;
      if (m.errNodeId == errNodeId) return m as usize; }
    }
    return 0;
  }

  findErrorMetaBySpan(errStart: i32, errEnd: i32): usize {
    if (this.errMetaPtr == 0 || this.errMetaCount <= 0) return 0;
    let mSz = sizeof(CstErrorMeta) as usize;
    // Prefer exact (start, end) match scanning backwards (most recent recovery attempt first).
    for (let i = this.errMetaCount - 1; i >= 0; i -= 1) {
      unsafe { let m = (this.errMetaPtr + (i as usize) * mSz) as CstErrorMeta;
      if (m.errStart == errStart && m.errEnd == errEnd) return m as usize; }
    }
    // Fallback: match by start offset.
    for (let i = this.errMetaCount - 1; i >= 0; i -= 1) {
      unsafe { let m = (this.errMetaPtr + (i as usize) * mSz) as CstErrorMeta;
      if (m.errStart == errStart) return m as usize; }
    }
    // Fallback: EOF error spans (glr.ms rewrites EOF span to previous token before trailing whitespace/newline).
    let tailLimit = this.srcLen - 2;
    if (tailLimit < 0) tailLimit = 0;
    if (errEnd >= tailLimit) {
      for (let i = this.errMetaCount - 1; i >= 0; i -= 1) {
        unsafe { let m = (this.errMetaPtr + (i as usize) * mSz) as CstErrorMeta;
        if (m.foundTokId == 0) return m as usize; }
      }
    }
    return 0;
  }

  nodePtr(id: i32): usize {
    return this.nodesPtr + ((id * CST_NODE_SIZE) as usize);
  }

  growNodes(): void {
    let newCap = (this.nodeCap * 2) if this.nodeCap > 0 else 64;
    let newBuf = scratchAllocPool(1, (newCap * CST_NODE_SIZE) as usize) if this.usePool1 else alloc((newCap * CST_NODE_SIZE) as usize);
    if (this.nodeCount > 0 && this.nodesPtr != 0) {
      copyBytes(newBuf, this.nodesPtr, (this.nodeCount * CST_NODE_SIZE) as usize);
    }
    this.nodesPtr = newBuf;
    this.nodeCap = newCap;
    if (this.merklePtr != 0) {
      this.ensureMetaCap(newCap);
    }
  }

  newNode(kind: i32, start: i32, end: i32): i32 {
    if (this.nodeCount >= this.nodeCap) {
      this.growNodes();
    }
    let id = this.nodeCount;
    this.nodeCount += 1;
    unsafe { let n = this.nodePtr(id) as CstNode;
    n.kind = kind as i16;
    let ff = CST_FIELD_NONE;
    if (kind == CST_ERROR) ff = ff | CST_FF_HAS_ERROR;
    else if (kind == CST_ANON_LIST) ff = ff | CST_FF_IS_ANON_LIST;
    else ff = ff | CST_FF_IS_LEAF;
    n.fieldFlags = ff as u16;
    if (start >= 0 && end >= start) {
      n.padLen = start;
      n.byteLen = end - start;
    } else {
      n.padLen = 0;
      n.byteLen = -1;
    }
    n.firstChild = -1;
    n.nextSibling = -1; }
    if (this.merklePtr != 0) {
      if (id >= this.metaCap) this.ensureMetaCap(id + 1);
      unsafe {
        (this.merklePtr as u64*)[id] = 0 as u64;
        (this.lrMetaPtr as u32*)[id] = CST_LR_META_NONE;
      }
    }
    return id;
  }

  nodePadLen(id: i32): i32 {
    if (id < 0 || id >= this.nodeCount) return 0;
    unsafe { return (this.nodePtr(id) as CstNode).padLen; }
  }

  nodeByteLen(id: i32): i32 {
    if (id < 0 || id >= this.nodeCount) return -1;
    unsafe { return (this.nodePtr(id) as CstNode).byteLen; }
  }

  nodeHasSpan(id: i32): bool {
    if (id < 0 || id >= this.nodeCount) return false;
    unsafe { return (this.nodePtr(id) as CstNode).byteLen >= 0; }
  }

  // Iterative top-down pass filling `outPtr[id]` with exact absolute start offsets for all
  // reachable nodes under `rootId`. Zero recursion; uses only Pool-0 scratch for DFS stack.
  fillAbsStarts(rootId: i32, outPtr: i32*): void {
    let cnt = this.nodeCount;
    if (rootId < 0 || rootId >= cnt || cnt <= 0) return;
    let _scGuard = new ScratchGuard(0);
    let cap = cnt if cnt > 64 else 64;
    let base = this.nodesPtr;
    unsafe { let stack = scratchAlloc((cap as usize) * 4usize) as i32*;
    let sp = 0;
    for (let i = 0; i < cnt; i += 1) {
      outPtr[i] = -1;
    }
    let rootWords = (base + ((rootId * CST_NODE_SIZE) as usize)) as i32*;
    outPtr[rootId] = rootWords[1] if rootWords[2] >= 0 else -1;
    stack[sp] = rootId;
    sp += 1;
    while (sp > 0) {
      sp -= 1;
      let id = stack[sp];
      let pnWords = (base + ((id * CST_NODE_SIZE) as usize)) as i32*;
      let cur = outPtr[id] if outPtr[id] >= 0 else 0;
      let c = pnWords[3];
      while (c >= 0 && c < cnt) {
        let cnWords = (base + ((c * CST_NODE_SIZE) as usize)) as i32*;
        let cByteLen = cnWords[2];
        if (cByteLen >= 0) {
          let cs = cur + cnWords[1];
          outPtr[c] = cs;
          cur = cs + cByteLen;
        } else {
          outPtr[c] = -1;
        }
        if (cnWords[3] >= 0) {
          if (sp >= cap) {
            let nc = cap * 2;
            let ns = scratchAlloc((nc as usize) * 4usize) as i32*;
            copyBytes(ns as usize, stack as usize, (sp * 4) as usize);
            stack = ns;
            cap = nc;
          }
          stack[sp] = c;
          sp += 1;
        }
        c = cnWords[4];
      }
    } }
  }

  // Compute absolute `[start, end]` of a single `targetId` reachable from `rootId`.
  computeNodeAbsSpan(rootId: i32, targetId: i32, outStart: i32*, outEnd: i32*): bool {
    let cnt = this.nodeCount;
    if (rootId < 0 || rootId >= cnt || targetId < 0 || targetId >= cnt) return false;
    unsafe { let rn = this.nodePtr(rootId) as CstNode;
    if (targetId == rootId) {
      if (rn.byteLen < 0) {
        outStart[0] = -1;
        outEnd[0] = -1;
      } else {
        outStart[0] = rn.padLen;
        outEnd[0] = rn.padLen + rn.byteLen;
      }
      return true;
    }
    let _scGuard = new ScratchGuard(0);
    let cap = 128;
    let stId = scratchAlloc((cap as usize) * 4usize) as i32*;
    let stBase = scratchAlloc((cap as usize) * 4usize) as i32*;
    let sp = 0;
    unsafe {
      stId[sp] = rootId;
      stBase[sp] = rn.padLen if rn.byteLen >= 0 else 0;
      sp += 1;
      while (sp > 0) {
        sp -= 1;
        let id = stId[sp];
        let cur = stBase[sp];
        let c = (this.nodePtr(id) as CstNode).firstChild;
        while (c >= 0 && c < cnt) {
          let cn = this.nodePtr(c) as CstNode;
          let cs = -1;
          let ce = -1;
          if (cn.byteLen >= 0) {
            cs = cur + cn.padLen;
            ce = cs + cn.byteLen;
            cur = ce;
          }
          if (c == targetId) {
            outStart[0] = cs;
            outEnd[0] = ce;
            return true;
          }
          if (cn.firstChild >= 0) {
            if (sp >= cap) {
              let nc = cap * 2;
              let nid = scratchAlloc((nc as usize) * 4usize) as i32*;
              let nbase = scratchAlloc((nc as usize) * 4usize) as i32*;
              copyBytes(nid as usize, stId as usize, (sp * 4) as usize);
              copyBytes(nbase as usize, stBase as usize, (sp * 4) as usize);
              stId = nid;
              stBase = nbase;
              cap = nc;
            }
            stId[sp] = c;
            stBase[sp] = cs if cs >= 0 else 0;
            sp += 1;
          }
          c = cn.nextSibling;
        }
      }
    } }
    return false;
  }

  setField(id: i32, fieldId: i32): void {
    if (id < 0 || id >= this.nodeCount) return;
    cstNodeSetFieldId(this.nodePtr(id), fieldId);
  }

  detachCopy(childId: i32): i32 {
    if (childId < 0) return -1;
    if (this.nodeCount >= this.nodeCap) {
      this.growNodes();
    }
    let copyId = this.nodeCount;
    this.nodeCount += 1;
    unsafe { let orig = this.nodePtr(childId) as CstNode;
    let c = this.nodePtr(copyId) as CstNode;
    c.kind = orig.kind;
    c.fieldFlags = orig.fieldFlags;
    c.padLen = orig.padLen;
    c.byteLen = orig.byteLen;
    c.firstChild = orig.firstChild;
    c.nextSibling = -1; }
    if (this.merklePtr != 0) {
      if (copyId >= this.metaCap) this.ensureMetaCap(copyId + 1);
      unsafe {
        (this.merklePtr as u64*)[copyId] = (this.merklePtr as u64*)[childId];
        (this.lrMetaPtr as u32*)[copyId] = (this.lrMetaPtr as u32*)[childId];
      }
    }
    return copyId;
  }

  addChild(parentId: i32, childId: i32): void {
    if (parentId < 0 || childId < 0) return;
    let pPtr = this.nodePtr(parentId);
    unsafe { let p = pPtr as CstNode;
    let c = this.nodePtr(childId) as CstNode;
    let cHas = c.byteLen >= 0;
    let cs = c.padLen;
    let ce = cs + c.byteLen;
    c.nextSibling = -1;
    if (p.firstChild < 0) {
      p.firstChild = childId;
      if (cHas) {
        if (p.byteLen < 0) {
          p.padLen = cs;
          p.byteLen = ce - cs;
          c.padLen = 0;
        } else {
          let ps = p.padLen;
          let pe = ps + p.byteLen;
          if (cs < ps) {
            p.padLen = cs;
            ps = cs;
          }
          if (ce > pe) pe = ce;
          p.byteLen = pe - ps;
          c.padLen = cs - ps;
        }
      }
    } else {
      let cur = p.firstChild;
      let tail = cur;
      let relCur = 0;
      let firstPosId = -1;
      while (cur >= 0) {
        let sn = this.nodePtr(cur) as CstNode;
        if (sn.byteLen >= 0) {
          if (firstPosId < 0) firstPosId = cur;
          relCur = relCur + sn.padLen + sn.byteLen;
        }
        tail = cur;
        cur = sn.nextSibling;
      }
      if (tail >= 0 && tail != childId) {
        (this.nodePtr(tail) as CstNode).nextSibling = childId;
      }
      if (cHas) {
        if (p.byteLen < 0) {
          p.padLen = cs;
          p.byteLen = ce - cs;
          c.padLen = 0;
        } else {
          let ps = p.padLen;
          let pe = ps + p.byteLen;
          let prevEnd = ps + relCur;
          if (cs < ps) {
            let shift = ps - cs;
            p.padLen = cs;
            if (firstPosId >= 0) {
              let fn = this.nodePtr(firstPosId) as CstNode;
              fn.padLen = fn.padLen + shift;
            }
            ps = cs;
          }
          if (ce > pe) pe = ce;
          p.byteLen = pe - ps;
          c.padLen = cs - prevEnd;
        }
      }
    }
    cstNodeSetIsLeaf(pPtr, false);
    if (cstNodeHasError(c)) {
      cstNodeSetHasError(pPtr, true);
    } }
  }

  spliceOrAdd(parentId: i32, childId: i32, copyChildren: bool, overrideFieldId: i32): void {
    if (parentId < 0 || childId < 0) return;
    unsafe { let cn = this.nodePtr(childId) as CstNode;
    if ((cn.kind as i32) == CST_ANON_LIST) {
      let effField = overrideFieldId if overrideFieldId >= 0 else cstNodeFieldId(cn);
      let first = cn.firstChild;
      if (first < 0) return;
      let cnHas = cn.byteLen >= 0;
      let aStart = cn.padLen;
      let aEnd = aStart + cn.byteLen;
      if (!copyChildren && effField < 0) {
        let pPtr = this.nodePtr(parentId);
        let p = pPtr as CstNode;
        let hasErr = cstNodeHasError(cn);
        let sub = first;
        let last = first;
        let firstAnonPos = -1;
        while (sub >= 0) {
          let sn = this.nodePtr(sub) as CstNode;
          if (cstNodeHasError(sn)) hasErr = true;
          if (firstAnonPos < 0 && sn.byteLen >= 0) firstAnonPos = sub;
          last = sub;
          sub = sn.nextSibling;
        }
        if (p.firstChild < 0) {
          p.firstChild = first;
          if (cnHas) {
            if (p.byteLen < 0) {
              p.padLen = aStart;
              p.byteLen = aEnd - aStart;
            } else {
              let ps = p.padLen;
              let pe = ps + p.byteLen;
              if (aStart < ps) {
                p.padLen = aStart;
                ps = aStart;
              }
              if (aEnd > pe) pe = aEnd;
              p.byteLen = pe - ps;
              if (firstAnonPos >= 0 && aStart != ps) {
                let fn = this.nodePtr(firstAnonPos) as CstNode;
                fn.padLen = fn.padLen + (aStart - ps);
              }
            }
          }
        } else {
          let cur = p.firstChild;
          let tail = cur;
          let relCur = 0;
          let firstPosId = -1;
          while (cur >= 0) {
            let sn = this.nodePtr(cur) as CstNode;
            if (sn.byteLen >= 0) {
              if (firstPosId < 0) firstPosId = cur;
              relCur = relCur + sn.padLen + sn.byteLen;
            }
            tail = cur;
            cur = sn.nextSibling;
          }
          if (tail >= 0) {
            (this.nodePtr(tail) as CstNode).nextSibling = first;
          }
          if (cnHas) {
            if (p.byteLen < 0) {
              p.padLen = aStart;
              p.byteLen = aEnd - aStart;
            } else {
              let ps = p.padLen;
              let pe = ps + p.byteLen;
              let prevEnd = ps + relCur;
              if (aStart < ps) {
                let shift = ps - aStart;
                p.padLen = aStart;
                if (firstPosId >= 0) {
                  let fn = this.nodePtr(firstPosId) as CstNode;
                  fn.padLen = fn.padLen + shift;
                }
                ps = aStart;
              }
              if (aEnd > pe) pe = aEnd;
              p.byteLen = pe - ps;
              if (firstAnonPos >= 0 && aStart != prevEnd) {
                let fan = this.nodePtr(firstAnonPos) as CstNode;
                fan.padLen = fan.padLen + (aStart - prevEnd);
              }
            }
          }
        }
        (this.nodePtr(last) as CstNode).nextSibling = -1;
        cstNodeSetIsLeaf(pPtr, false);
        if (hasErr) cstNodeSetHasError(pPtr, true);
        return;
      }
      let sub = first;
      let subCur = aStart if cnHas else 0;
      while (sub >= 0) {
        let sn = this.nodePtr(sub) as CstNode;
        let nextSub = sn.nextSibling;
        let subHas = sn.byteLen >= 0;
        let subAbsStart = 0;
        let subAbsEnd = 0;
        if (subHas) {
          subAbsStart = subCur + sn.padLen;
          subAbsEnd = subAbsStart + sn.byteLen;
          subCur = subAbsEnd;
        }
        let ins = this.detachCopy(sub) if copyChildren else sub;
        let insN = this.nodePtr(ins) as CstNode;
        if (!copyChildren) insN.nextSibling = -1;
        if (subHas) {
          insN.padLen = subAbsStart;
        }
        if (effField >= 0 && cstNodeFieldId(insN) < 0) {
          this.setField(ins, effField);
        }
        this.addChild(parentId, ins);
        sub = nextSub;
      }
      return;
    } }
    let ins = this.detachCopy(childId) if copyChildren else childId;
    unsafe { if (!copyChildren) (this.nodePtr(ins) as CstNode).nextSibling = -1;
    if (overrideFieldId >= 0 && cstNodeFieldId(this.nodePtr(ins) as CstNode) < 0) {
      this.setField(ins, overrideFieldId);
    } }
    this.addChild(parentId, ins);
  }

  kind(id: i32): i32 {
    return cstPtrKind(this.nodePtr(id));
  }

  hasError(id: i32): bool {
    if (id < 0 || id >= this.nodeCount) return true;
    return cstPtrHasError(this.nodePtr(id));
  }

  isDirty(id: i32): bool {
    if (id < 0 || id >= this.nodeCount) return false;
    return cstPtrIsDirty(this.nodePtr(id));
  }

  fieldOf(id: i32): i32 {
    if (id < 0 || id >= this.nodeCount) return -1;
    return cstPtrFieldId(this.nodePtr(id));
  }

  markDirty(id: i32): void {
    if (id < 0 || id >= this.nodeCount) return;
    cstNodeSetDirty(this.nodePtr(id), true);
  }

  clearDirty(id: i32): void {
    if (id < 0 || id >= this.nodeCount) return;
    cstNodeSetDirty(this.nodePtr(id), false);
  }

  // Dirty-only edit propagation on relative-span CST:
  // Touches ONLY nodes overlapping `[s, oe]` (plus the single boundary sibling's `padLen`
  // when an edit changes a trivia gap). Clean pre-/post-edit subtrees suffer 0 mutations.
  private applyEditNodeRec(
    id: i32,
    absStart: i32,
    absEnd: i32,
    newAbsStart: i32,
    newAbsEnd: i32,
    s: i32,
    oe: i32,
    ne: i32,
    delta: i32,
    depth: i32
  ): void {
    if (id < 0 || id >= this.nodeCount || depth > 512) return;
    let nPtr = this.nodePtr(id);
    unsafe { let n = nPtr as CstNode;
    cstNodeSetDirty(nPtr, true);
    n.byteLen = newAbsEnd - newAbsStart;
    this.lastEditMutations += 1;

    let oldCur = absStart;
    let newCur = newAbsStart;
    let c = n.firstChild;
    while (c >= 0 && c < this.nodeCount) {
      let cnPtr = this.nodePtr(c);
      let cn = cnPtr as CstNode;
      if (cn.byteLen >= 0) {
        let cs = oldCur + cn.padLen;
        let ce = cs + cn.byteLen;
        if (ce < s) {
          // Pre-edit clean child: 0 mutations, do not descend.
          let expectedPad = cs - newCur;
          if (expectedPad != cn.padLen) {
            cn.padLen = expectedPad;
            this.lastEditMutations += 1;
          }
          oldCur = ce;
          newCur = ce;
        } else if (cs > oe) {
          // Post-edit clean child: 0 descent; only adjust `padLen` if a trivia gap itself changed.
          let cNewStart = cs + delta;
          let cNewEnd = ce + delta;
          let expectedPad = cNewStart - newCur;
          if (expectedPad != cn.padLen) {
            cn.padLen = expectedPad;
            this.lastEditMutations += 1;
          }
          oldCur = ce;
          newCur = cNewEnd;
        } else {
          // Overlapping dirty child: adjust `padLen` if needed and recurse.
          let cNewStart = (cs + delta) if cs >= oe else (s if cs > s else cs);
          let cNewEnd = (ce + delta) if ce >= oe else (ne if ce < ne else ce);
          if (cNewEnd < cNewStart) cNewEnd = cNewStart;
          let expectedPad = cNewStart - newCur;
          if (expectedPad != cn.padLen) {
            cn.padLen = expectedPad;
          }
          this.applyEditNodeRec(c, cs, ce, cNewStart, cNewEnd, s, oe, ne, delta, depth + 1);
          oldCur = ce;
          newCur = cNewEnd;
        }
      }
      c = cn.nextSibling;
    } }
  }

  applyEditAt(rootId: i32, edit: TextEdit): i32 {
    let s = edit.startByte if edit.startByte >= 0 else 0;
    let oe = edit.oldEndByte if edit.oldEndByte >= s else s;
    let ne = edit.newEndByte if edit.newEndByte >= s else s;
    let delta = ne - oe;
    let nextLen = this.srcLen + delta;
    this.srcLen = nextLen if nextLen >= 0 else 0;
    this.lastEditMutations = 0;

    if (rootId < 0 || rootId >= this.nodeCount) return 0;
    unsafe { let r = this.nodePtr(rootId) as CstNode;
    if (r.byteLen < 0) return 0;
    let rs = r.padLen;
    let re = rs + r.byteLen;
    if (re < s) return 0;
    if (rs > oe) {
      r.padLen = rs + delta;
      this.lastEditMutations = 1;
      return 1;
    }
    let rNewStart = (rs + delta) if rs >= oe else (s if rs > s else rs);
    let rNewEnd = (re + delta) if re >= oe else (ne if re < ne else re);
    if (rNewEnd < rNewStart) rNewEnd = rNewStart;
    if (rNewStart != rs) r.padLen = rNewStart;
    this.applyEditNodeRec(rootId, rs, re, rNewStart, rNewEnd, s, oe, ne, delta, 0); }
    return this.lastEditMutations;
  }

  applyEdit(edit: TextEdit): void {
    let rid = this.lastRootId if (this.lastRootId >= 0 && this.lastRootId < this.nodeCount) else (0 if this.nodeCount > 0 else -1);
    this.applyEditAt(rid, edit);
  }

  // Ping-pong double-buffer DFS pre-order compaction.
  // Swaps `nodesPtr <-> altNodesPtr` so repeated compactions allocate ZERO heap memory after warmup.
  compact(rootId: i32): i32 {
    let cnt = this.nodeCount;
    if (rootId < 0 || rootId >= cnt || cnt <= 0 || this.nodesPtr == 0) {
      return 0;
    }
    let _scGuard = new ScratchGuard(0);
    unsafe { let remap = scratchAlloc((cnt * 4) as usize) as i32*;
    let order = scratchAlloc((cnt * 4) as usize) as i32*;
    let stackCap = cnt if cnt > 64 else 64;
    let stack = scratchAlloc((stackCap * 4) as usize) as i32*;
    let kidCap = 64;
    let kids = scratchAlloc((kidCap * 4) as usize) as i32*;
    unsafe {
      for (let i = 0; i < cnt; i += 1) {
        remap[i] = -1;
      }
      let sp = 0;
      let newCount = 0;
      stack[sp] = rootId;
      sp += 1;

      // Iterative DFS pre-order traversal (left-to-right children).
      while (sp > 0) {
        sp -= 1;
        let oldId = stack[sp];
        if (oldId < 0 || oldId >= cnt || remap[oldId] >= 0) continue;
        remap[oldId] = newCount;
        order[newCount] = oldId;
        newCount += 1;

        let kc = 0;
        let c = (this.nodePtr(oldId) as CstNode).firstChild;
        while (c >= 0 && c < cnt) {
          if (kc >= kidCap) {
            let nkc = kidCap * 2;
            let nk = scratchAlloc((nkc * 4) as usize) as i32*;
            copyBytes(nk as usize, kids as usize, (kc * 4) as usize);
            kids = nk;
            kidCap = nkc;
          }
          kids[kc] = c;
          kc += 1;
          c = (this.nodePtr(c) as CstNode).nextSibling;
        }
        if (sp + kc > stackCap) {
          let nsc = stackCap * 2;
          while (nsc < sp + kc) nsc = nsc * 2;
          let ns = scratchAlloc((nsc * 4) as usize) as i32*;
          copyBytes(ns as usize, stack as usize, (sp * 4) as usize);
          stack = ns;
          stackCap = nsc;
        }
        for (let ki = kc - 1; ki >= 0; ki -= 1) {
          stack[sp] = kids[ki];
          sp += 1;
        }
      }

      // Ensure ping-pong alternate buffer has enough capacity; never allocate once sized.
      if (this.altNodesPtr == 0 || this.altNodeCap < newCount) {
        let targetCap = this.nodeCap if this.nodeCap > newCount else newCount;
        if (targetCap < 64) targetCap = 64;
        let byteSize = (targetCap * CST_NODE_SIZE) as usize;
        this.altNodesPtr = scratchAllocPool(1, byteSize) if this.usePool1 else alloc(byteSize);
        this.altNodeCap = targetCap;
      }

      let oldBase = this.nodesPtr;
      let newBuf = this.altNodesPtr;
      for (let nid = 0; nid < newCount; nid += 1) {
        let oid = order[nid];
        let src = (oldBase + ((oid * CST_NODE_SIZE) as usize)) as CstNode;
        let dst = (newBuf + ((nid * CST_NODE_SIZE) as usize)) as CstNode;
        dst.kind = src.kind;
        dst.fieldFlags = src.fieldFlags;
        dst.padLen = src.padLen;
        dst.byteLen = src.byteLen;
        dst.firstChild = remap[src.firstChild] if (src.firstChild >= 0 && src.firstChild < cnt) else -1;
        dst.nextSibling = -1 if nid == 0 else (remap[src.nextSibling] if (src.nextSibling >= 0 && src.nextSibling < cnt) else -1);
      }

      // Swap node buffers in place (zero leak across 100+ compactions).
      let prevNodesPtr = this.nodesPtr;
      let prevNodeCap = this.nodeCap;
      this.nodesPtr = newBuf;
      this.nodeCap = this.altNodeCap;
      this.altNodesPtr = prevNodesPtr;
      this.altNodeCap = prevNodeCap;
      this.nodeCount = newCount;

      // Ping-pong incremental metadata side arrays if enabled.
      if (this.merklePtr != 0) {
        if (this.altMerklePtr == 0 || this.altMetaCap < newCount) {
          let targetMetaCap = this.metaCap if this.metaCap > newCount else newCount;
          if (targetMetaCap < 64) targetMetaCap = 64;
          let mBytes = (targetMetaCap as usize) * 8usize;
          let lBytes = (targetMetaCap as usize) * 4usize;
          this.altMerklePtr = scratchAllocPool(1, mBytes) if this.usePool1 else alloc(mBytes);
          this.altLrMetaPtr = scratchAllocPool(1, lBytes) if this.usePool1 else alloc(lBytes);
          this.altMetaCap = targetMetaCap;
        }
        let oldM = this.merklePtr as u64*;
        let oldL = this.lrMetaPtr as u32*;
        let newM = this.altMerklePtr as u64*;
        let newL = this.altLrMetaPtr as u32*;
        for (let nid = 0; nid < newCount; nid += 1) {
          let oid = order[nid];
          newM[nid] = oldM[oid] if oid < this.metaCap else (0 as u64);
          newL[nid] = oldL[oid] if oid < this.metaCap else CST_LR_META_NONE;
        }
        let prevM = this.merklePtr;
        let prevL = this.lrMetaPtr;
        let prevMC = this.metaCap;
        this.merklePtr = this.altMerklePtr;
        this.lrMetaPtr = this.altLrMetaPtr;
        this.metaCap = this.altMetaCap;
        this.altMerklePtr = prevM;
        this.altLrMetaPtr = prevL;
        this.altMetaCap = prevMC;
      }

      if (this.errMetaPtr != 0 && this.errMetaCount > 0) {
        let mSz = sizeof(CstErrorMeta) as usize;
        for (let ei = 0; ei < this.errMetaCount; ei += 1) {
          let em = (this.errMetaPtr + (ei as usize) * mSz) as CstErrorMeta;
          if (em.errNodeId >= 0 && em.errNodeId < cnt) {
            em.errNodeId = remap[em.errNodeId];
          }
        }
      }
      this.lastRootId = 0;
      return 0;
    } }
  }

  childCount(id: i32): i32 {
    let count = 0;
    unsafe { let c = (this.nodePtr(id) as CstNode).firstChild;
    while (c >= 0) {
      count += 1;
      c = (this.nodePtr(c) as CstNode).nextSibling;
    } }
    return count;
  }
}

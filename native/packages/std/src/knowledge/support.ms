// SPDX-License-Identifier: AGPL-3.0-or-later
// Self-contained support primitives for @modelscript/std/knowledge:
// arena wrapper, ScratchPool, StdBuf, StringInterner, and minimal symbolic-AST view.
// Stage-0 compatible (no generics, class records, strictly unsafe-audited).
import { alloc } from "../mem/arena";
import { bytesEqual, copyBytes, fillBytes } from "../mem/bytes";

// Module-level retain prevents escape-to-scratch promotion of persistent arena allocations returned via knAlloc.
let gKnRetain: usize = 0;

export function knAlloc(bytes: i32): usize {
  let sz: i32 = bytes if bytes > 0 else 1;
  let p: usize = alloc(sz as usize);
  gKnRetain = p;
  return p;
}

export function knAllocU8(count: i32): u8* {
  let sz: i32 = count if count > 0 else 1;
  unsafe {
    return knAlloc(sz) as u8*;
  }
}

export function knAllocI32(count: i32): i32* {
  let sz: i32 = count if count > 0 else 1;
  unsafe {
    return knAlloc(sz * 4) as i32*;
  }
}

export function knAllocI64(count: i32): i64* {
  let sz: i32 = count if count > 0 else 1;
  unsafe {
    return knAlloc(sz * 8) as i64*;
  }
}

export function knAllocF64(count: i32): f64* {
  let sz: i32 = count if count > 0 else 1;
  unsafe {
    return knAlloc(sz * 8) as f64*;
  }
}

export function knLoadU8(addr: usize): u8 {
  unsafe {
    let p = addr as u8*;
    return p[0];
  }
}

export function knStoreU8(addr: usize, val: u8): void {
  unsafe {
    let p = addr as u8*;
    p[0] = val;
  }
}

export function knLoadI32(addr: usize): i32 {
  unsafe {
    let p = addr as i32*;
    return p[0];
  }
}

export function knStoreI32(addr: usize, val: i32): void {
  unsafe {
    let p = addr as i32*;
    p[0] = val;
  }
}

export function knLoadI64(addr: usize): i64 {
  unsafe {
    let p = addr as i64*;
    return p[0];
  }
}

export function knStoreI64(addr: usize, val: i64): void {
  unsafe {
    let p = addr as i64*;
    p[0] = val;
  }
}

export function knLoadF64(addr: usize): f64 {
  unsafe {
    let p = addr as f64*;
    return p[0];
  }
}

export function knStoreF64(addr: usize, val: f64): void {
  unsafe {
    let p = addr as f64*;
    p[0] = val;
  }
}

export function knCopy(dst: usize, src: usize, bytes: i32): void {
  if (bytes <= 0) return;
  copyBytes(dst, src, bytes as usize);
}

export function knZero(dst: usize, bytes: i32): void {
  if (bytes <= 0) return;
  fillBytes(dst, 0u8, bytes as usize);
}

// -----------------------------------------------------------------------------
// Minimal symbolic-AST constants & view (mirrors legacy stage0/ast + dsl/sym)
// -----------------------------------------------------------------------------

export const NK_INT: i32 = 30;
export const NK_STR: i32 = 32;
export const NK_IDENT: i32 = 33;
export const NK_CALL: i32 = 37;

export class SymBlockHeader {
  entPtr: usize;
  entLen: i32;
  blkPtr: usize;
  blkLen: i32;
  firstExpr: usize;
  exprCount: i32;
}

export class SymNode {
  kind: i32;
  op: i32;
  resolvedType: i32;
  intVal: i32;
  floatVal: f64;
  namePtr: usize;
  nameLen: i32;
  leftPtr: usize;
  rightPtr: usize;
  nextPtr: usize;
}

export function reloc(p: usize, delta: usize): usize {
  return (p + delta) if p != 0 else 0;
}

export function symStrEq(p1: usize, l1: i32, p2: usize, l2: i32): bool {
  if (l1 != l2) return false;
  if (l1 <= 0) return true;
  if (p1 == 0 || p2 == 0) return false;
  return bytesEqual(p1, p2, l1 as usize);
}

export function symLitEq(p: usize, len: i32, s: usize): bool {
  if (s == 0) return len == 0;
  let sl: i32 = 0;
  unsafe {
    let sp = s as u8*;
    while (sp[sl] != 0u8) sl += 1;
  }
  return symStrEq(p, len, s, sl);
}

// -----------------------------------------------------------------------------
// Scoped linear-memory ScratchPool
// -----------------------------------------------------------------------------

function align8(n: i32): i32 {
  let clamped: i32 = 8 if n < 8 else n;
  return (clamped + 7) & ~7;
}

export class ScratchSlab {
  prev: ScratchSlab;
  base: usize;
  cap: i32;
}

export class ScratchPool {
  basePtr: usize;
  capacityBytes: i32;
  offset: i32;
  activeScopeDepth: i32;
  disposed: bool;
  slabCount: i32;
  slabsHead: ScratchSlab;

  allocBytes(byteLength: i32): usize {
    unsafe {
      if ((this as usize) == 0 || this.disposed) return 0;
    }
    let size: i32 = align8(byteLength);
    if (this.offset + size > this.capacityBytes) {
      scratchPoolGrow(this, size);
    }
    let ptrOut: usize = this.basePtr + (this.offset as usize);
    this.offset = this.offset + size;
    return ptrOut;
  }

  allocF64(length: i32): f64* {
    let n: i32 = length if length > 0 else 1;
    unsafe {
      return this.allocBytes(n * 8) as f64*;
    }
  }

  allocI32(length: i32): i32* {
    let n: i32 = length if length > 0 else 1;
    unsafe {
      return this.allocBytes(n * 4) as i32*;
    }
  }

  allocU8(length: i32): u8* {
    let n: i32 = length if length > 0 else 1;
    unsafe {
      return this.allocBytes(n) as u8*;
    }
  }

  scope(): ScratchScope {
    let prevDepth: i32 = this.activeScopeDepth;
    this.activeScopeDepth = prevDepth + 1;
    let sc = new ScratchScope();
    sc.pool = this;
    sc.savedBase = this.basePtr;
    sc.savedOffset = this.offset;
    sc.savedDepth = prevDepth;
    return sc;
  }

  restore(savedBase: usize, savedOffset: i32, savedDepth: i32): void {
    unsafe {
      if ((this as usize) == 0) return;
      if (this.activeScopeDepth <= savedDepth) return;
      this.activeScopeDepth = savedDepth;
      if (this.disposed) return;
      if (this.basePtr == savedBase) {
        this.offset = savedOffset;
      } else {
        this.offset = 0;
      }
      if (this.activeScopeDepth == 0 && this.offset == 0 && this.slabCount > 1 && (this.slabsHead as usize) != 0) {
        this.slabsHead.prev = 0 as ScratchSlab;
        this.slabCount = 1;
      }
    }
  }

  reset(): void {
    unsafe {
      if ((this as usize) == 0 || this.disposed) return;
    }
    this.offset = 0;
    this.activeScopeDepth = 0;
  }

  used(): i32 {
    unsafe {
      if ((this as usize) == 0 || this.disposed) return 0;
    }
    return this.offset;
  }

  capacity(): i32 {
    unsafe {
      if ((this as usize) == 0 || this.disposed) return 0;
    }
    return this.capacityBytes;
  }

  depth(): i32 {
    unsafe {
      if ((this as usize) == 0) return 0;
    }
    return this.activeScopeDepth;
  }

  dispose(): void {
    unsafe {
      if ((this as usize) == 0 || this.disposed) return;
      this.slabsHead = 0 as ScratchSlab;
    }
    this.disposed = true;
    this.activeScopeDepth = 0;
    this.slabCount = 0;
    this.basePtr = 0;
    this.capacityBytes = 0;
    this.offset = 0;
  }
}

export class ScratchScope {
  pool: ScratchPool;
  savedBase: usize;
  savedOffset: i32;
  savedDepth: i32;

  allocBytes(byteLength: i32): usize {
    return this.pool.allocBytes(byteLength);
  }

  allocF64(length: i32): f64* {
    return this.pool.allocF64(length);
  }

  allocI32(length: i32): i32* {
    return this.pool.allocI32(length);
  }

  allocU8(length: i32): u8* {
    return this.pool.allocU8(length);
  }

  exit(): void {
    unsafe {
      if ((this.pool as usize) != 0) {
        this.pool.restore(this.savedBase, this.savedOffset, this.savedDepth);
      }
    }
  }

  dispose(): void {
    this.exit();
  }
}

function scratchPoolGrow(pool: ScratchPool, minBytes: i32): void {
  let doubled: i32 = pool.capacityBytes * 2;
  let target: i32 = minBytes if minBytes > doubled else doubled;
  if (target < 65536) target = 65536;
  let allocBytes: i32 = align8(target);
  let slabMem: usize = knAlloc(allocBytes);
  let rec = new ScratchSlab();
  rec.prev = pool.slabsHead;
  rec.base = slabMem;
  rec.cap = allocBytes;
  pool.slabsHead = rec;
  pool.slabCount = pool.slabCount + 1;
  pool.basePtr = slabMem;
  pool.capacityBytes = allocBytes;
  pool.offset = 0;
}

export function scratchPoolNew(initialCapacityBytes: i32): ScratchPool {
  let capInit: i32 = initialCapacityBytes if initialCapacityBytes > 64 else 64;
  let cap: i32 = align8(capInit);
  let p = new ScratchPool();
  let slabMem: usize = knAlloc(cap);
  let rec = new ScratchSlab();
  unsafe {
    rec.prev = 0 as ScratchSlab;
  }
  rec.base = slabMem;
  rec.cap = cap;
  p.slabsHead = rec;
  p.slabCount = 1;
  p.basePtr = slabMem;
  p.capacityBytes = cap;
  p.offset = 0;
  p.activeScopeDepth = 0;
  p.disposed = false;
  return p;
}

export function scratchPoolFromBuffer(bufPtr: usize, capacityBytes: i32): ScratchPool {
  let p = new ScratchPool();
  let rem: usize = bufPtr % 8usize;
  let alignedPtr: usize = bufPtr if rem == 0 else bufPtr + (8usize - rem);
  let lost: i32 = (alignedPtr - bufPtr) as i32;
  let cap: i32 = capacityBytes - lost;
  p.basePtr = alignedPtr;
  p.capacityBytes = (cap & ~7) if cap > 0 else 0;
  p.offset = 0;
  p.activeScopeDepth = 0;
  p.disposed = false;
  p.slabCount = 1;
  unsafe {
    p.slabsHead = 0 as ScratchSlab;
  }
  return p;
}

export function scratchScope(pool: ScratchPool): ScratchScope {
  return pool.scope();
}

// -----------------------------------------------------------------------------
// Growable Byte Buffer (StdBuf)
// -----------------------------------------------------------------------------

export class StdBuf {
  data: u8*;
  len: i32;
  cap: i32;
}

export function stdBufNew(cap: i32): StdBuf {
  let c: i32 = cap if cap > 0 else 16;
  let b = new StdBuf();
  b.data = knAllocU8(c);
  b.len = 0;
  b.cap = c;
  return b;
}

export function stdBufByte(b: StdBuf, v: i32): void {
  unsafe {
    if ((b as usize) == 0) return;
    if (b.len + 1 > b.cap) {
      let nc: i32 = b.cap * 2 if b.cap > 0 else 16;
      let nd: u8* = knAllocU8(nc);
      copyBytes(nd as usize, b.data as usize, b.len as usize);
      b.data = nd;
      b.cap = nc;
    }
    b.data[b.len] = (v & 255) as u8;
    b.len += 1;
  }
}

export function stdBufLen(b: StdBuf): i32 {
  unsafe {
    if ((b as usize) == 0) return 0;
  }
  return b.len;
}

export function stdBufStr(b: StdBuf, s: u8*): void {
  unsafe {
    if ((b as usize) == 0 || (s as usize) == 0) return;
    let i: i32 = 0;
    while (s[i] != 0u8) {
      stdBufByte(b, s[i] as i32);
      i += 1;
    }
  }
}

export function stdBufI32(b: StdBuf, v: i32): void {
  unsafe {
    if ((b as usize) == 0) return;
  }
  if (v == 0) {
    stdBufByte(b, 48);
    return;
  }
  let n: i64 = v as i64;
  if (n < 0) {
    stdBufByte(b, 45);
    n = -n;
  }
  let tmp: u8* = knAllocU8(24);
  let k: i32 = 0;
  unsafe {
    while (n > 0) {
      tmp[k] = (48 + ((n % 10) as i32)) as u8;
      k += 1;
      n = n / 10;
    }
    while (k > 0) {
      k -= 1;
      stdBufByte(b, tmp[k] as i32);
    }
  }
}

export function stdBufU32(b: StdBuf, v: i32): void {
  stdBufByte(b, v & 255);
  stdBufByte(b, (v >> 8) & 255);
  stdBufByte(b, (v >> 16) & 255);
  stdBufByte(b, (v >> 24) & 255);
}

export function stdBufPatch32(b: StdBuf, offset: i32, v: i32): void {
  unsafe {
    if ((b as usize) == 0) return;
    if (offset < 0 || offset + 4 > b.len) return;
    b.data[offset] = (v & 255) as u8;
    b.data[offset + 1] = ((v >> 8) & 255) as u8;
    b.data[offset + 2] = ((v >> 16) & 255) as u8;
    b.data[offset + 3] = ((v >> 24) & 255) as u8;
  }
}

export function stdBufReset(b: StdBuf): void {
  unsafe {
    if ((b as usize) != 0) b.len = 0;
  }
}

export function stdBufDataPtr(b: StdBuf): usize {
  unsafe {
    if ((b as usize) == 0) return 0;
    return b.data as usize;
  }
}

export function stdBufSlice(b: StdBuf, p: u8*, len: i32): void {
  unsafe {
    if ((b as usize) == 0 || (p as usize) == 0 || len <= 0) return;
    for (let i: i32 = 0; i < len; i += 1) {
      stdBufByte(b, p[i] as i32);
    }
  }
}

// -----------------------------------------------------------------------------
// Zero-copy UTF-8 StringInterner
// -----------------------------------------------------------------------------

function knFnv1aSlice(p: usize, len: i32): i32 {
  let h: u32 = 2166136261u32;
  unsafe {
    let bp = p as u8*;
    for (let i: i32 = 0; i < len; i += 1) {
      h = h ^ (bp[i] as u32);
      h = h * 16777619u32;
    }
  }
  return (h as i32) & 0x7FFFFFFF;
}

export class StringInterner {
  count: i32;
  entryCap: i32;
  offsPtr: i32*;
  lensPtr: i32*;
  hashesPtr: i32*;
  dataPtr: u8*;
  dataLen: i32;
  dataCap: i32;
  bucketsPtr: i32*;
  bucketCap: i32;
}

export function stringInternerNew(initEntries: i32, initBytes: i32): StringInterner {
  let eCap: i32 = initEntries if initEntries > 64 else 64;
  let dCap: i32 = initBytes if initBytes > 4096 else 4096;
  let bCap: i32 = 128;
  while (bCap < eCap * 2) bCap = bCap << 1;

  let si = new StringInterner();
  si.count = 0;
  si.entryCap = eCap;
  si.offsPtr = knAllocI32(eCap);
  si.lensPtr = knAllocI32(eCap);
  si.hashesPtr = knAllocI32(eCap);
  si.dataPtr = knAllocU8(dCap);
  si.dataLen = 0;
  si.dataCap = dCap;
  si.bucketsPtr = knAllocI32(bCap);
  si.bucketCap = bCap;
  unsafe {
    for (let i: i32 = 0; i < bCap; i += 1) {
      si.bucketsPtr[i] = -1;
    }
  }
  return si;
}

function stringInternerRehash(si: StringInterner, newBCap: i32): void {
  let nb: i32* = knAllocI32(newBCap);
  unsafe {
    for (let i: i32 = 0; i < newBCap; i += 1) {
      nb[i] = -1;
    }
    let mask: i32 = newBCap - 1;
    for (let id: i32 = 0; id < si.count; id += 1) {
      let slot: i32 = si.hashesPtr[id] & mask;
      while (nb[slot] >= 0) slot = (slot + 1) & mask;
      nb[slot] = id;
    }
  }
  si.bucketsPtr = nb;
  si.bucketCap = newBCap;
}

export function stringInternerLookup(si: StringInterner, p: usize, len: i32): i32 {
  unsafe {
    if ((si as usize) == 0 || len < 0) return -1;
    let h: i32 = knFnv1aSlice(p, len);
    let mask: i32 = si.bucketCap - 1;
    let slot: i32 = h & mask;
    while (true) {
      let id: i32 = si.bucketsPtr[slot];
      if (id < 0) return -1;
      if (si.hashesPtr[id] == h && si.lensPtr[id] == len) {
        let existing: usize = (si.dataPtr as usize) + (si.offsPtr[id] as usize);
        if (bytesEqual(existing, p, len as usize)) return id;
      }
      slot = (slot + 1) & mask;
    }
  }
  return -1;
}

export function stringInternerIntern(si: StringInterner, p: usize, len: i32): i32 {
  unsafe {
    if ((si as usize) == 0 || len < 0) return -1;
    let h: i32 = knFnv1aSlice(p, len);
    let mask: i32 = si.bucketCap - 1;
    let slot: i32 = h & mask;
    while (true) {
      let id: i32 = si.bucketsPtr[slot];
      if (id < 0) break;
      if (si.hashesPtr[id] == h && si.lensPtr[id] == len) {
        let existing: usize = (si.dataPtr as usize) + (si.offsPtr[id] as usize);
        if (bytesEqual(existing, p, len as usize)) return id;
      }
      slot = (slot + 1) & mask;
    }

    if (si.count >= si.entryCap) {
      let newECap: i32 = si.entryCap * 2;
      let no: i32* = knAllocI32(newECap);
      let nl: i32* = knAllocI32(newECap);
      let nh: i32* = knAllocI32(newECap);
      copyBytes(no as usize, si.offsPtr as usize, (si.count as usize) * 4usize);
      copyBytes(nl as usize, si.lensPtr as usize, (si.count as usize) * 4usize);
      copyBytes(nh as usize, si.hashesPtr as usize, (si.count as usize) * 4usize);
      si.offsPtr = no;
      si.lensPtr = nl;
      si.hashesPtr = nh;
      si.entryCap = newECap;
    }

    if ((si.count + 1) * 10 >= si.bucketCap * 7) {
      stringInternerRehash(si, si.bucketCap * 2);
      mask = si.bucketCap - 1;
      slot = h & mask;
      while (si.bucketsPtr[slot] >= 0) slot = (slot + 1) & mask;
    }

    let needed: i32 = si.dataLen + len + 1;
    if (needed > si.dataCap) {
      let newDCap: i32 = si.dataCap * 2;
      while (newDCap < needed) newDCap = newDCap * 2;
      let nd: u8* = knAllocU8(newDCap);
      copyBytes(nd as usize, si.dataPtr as usize, si.dataLen as usize);
      si.dataPtr = nd;
      si.dataCap = newDCap;
    }

    let off: i32 = si.dataLen;
    let dst: usize = (si.dataPtr as usize) + (off as usize);
    if (len > 0) {
      copyBytes(dst, p, len as usize);
    }
    let dstp = dst as u8*;
    dstp[len] = 0u8;
    si.dataLen = needed;

    let newId: i32 = si.count;
    si.offsPtr[newId] = off;
    si.lensPtr[newId] = len;
    si.hashesPtr[newId] = h;
    si.bucketsPtr[slot] = newId;
    si.count = newId + 1;
    return newId;
  }
}

export function stringInternerPtr(si: StringInterner, id: i32): usize {
  unsafe {
    if ((si as usize) == 0 || id < 0 || id >= si.count) return 0;
    return (si.dataPtr as usize) + (si.offsPtr[id] as usize);
  }
}

export function stringInternerLen(si: StringInterner, id: i32): i32 {
  unsafe {
    if ((si as usize) == 0 || id < 0 || id >= si.count) return 0;
    return si.lensPtr[id];
  }
}

export function stringInternerEqSlice(si: StringInterner, id: i32, p: usize, len: i32): bool {
  unsafe {
    if ((si as usize) == 0 || id < 0 || len < 0 || id >= si.count || si.lensPtr[id] != len) return false;
    return bytesEqual((si.dataPtr as usize) + (si.offsPtr[id] as usize), p, len as usize);
  }
}

export function stringInternerCount(si: StringInterner): i32 {
  unsafe {
    if ((si as usize) == 0) return 0;
    return si.count;
  }
}

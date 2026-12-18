// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable Zero-Cost Allocator Interface: Bump (Arena), Fixed Stack Buffer, and O(1) Freelist Pool.
import { ByteAllocator } from "../core/traits";
import { stdAlloc } from "../alloc/arena";

export const ALLOC_BUMP: i32 = 1;
export const ALLOC_STACK: i32 = 2;
export const ALLOC_POOL: i32 = 3;
export const ALLOC_ATOMIC_BUMP: i32 = 4;
export const ALLOC_MT_POOL: i32 = 5;

const ATOMIC_RELAXED: i32 = 0;
const ATOMIC_ACQUIRE: i32 = 1;
const ATOMIC_RELEASE: i32 = 2;
const ATOMIC_SEQCST: i32 = 3;

const OFF_OFFSET: usize = 4;
const OFF_BASE: usize = 16;
const OFF_FREE_HEAD: usize = 24;

export struct Allocator {
  kind: i32;
  offset: i32;
  cap: i32;
  elemSize: i32;
  base: usize;
  _padBase: i32;
  freeHead: usize;
  _padFree: i32;
}

@unsafe
function zeroMem(ptr: usize, bytes: i32): void {
  for (let i: i32 = 0; i < bytes; i++) {
    store<u8>(ptr + (i as usize), 0);
  }
}

@unsafe
function initPoolFreelist(a: Allocator): void {
  if (a.base == 0 || a.cap <= 0 || a.elemSize < 4) {
    a.freeHead = 0;
    return;
  }
  let sz: i32 = a.elemSize;
  for (let i: i32 = 0; i < a.cap; i++) {
    let slot: usize = a.base + ((i * sz) as usize);
    let nextSlot: usize = 0;
    if (i + 1 < a.cap) nextSlot = a.base + (((i + 1) * sz) as usize);
    store<usize>(slot, nextSlot);
  }
  a.freeHead = a.base;
  a.offset = 0;
}

@unsafe
function initMtPoolFreelist(aPtr: usize, base: usize, sz: i32, cap: i32): void {
  if (base == 0 || cap <= 0 || sz < 8) {
    atomicStore<i64>(aPtr + OFF_FREE_HEAD, (0 as i64), ATOMIC_RELEASE);
    atomicStore<i32>(aPtr + OFF_OFFSET, 0, ATOMIC_RELEASE);
    return;
  }
  for (let i: i32 = 0; i < cap; i++) {
    let slot: usize = base + ((i * sz) as usize);
    let nextIdx1: i32 = 0;
    if (i + 1 < cap) nextIdx1 = i + 2;
    atomicStore<i32>(slot, nextIdx1, ATOMIC_RELAXED);
  }
  let prevTag: i32 = (atomicLoad<i64>(aPtr + OFF_FREE_HEAD, ATOMIC_RELAXED) >> ((32 as i64))) as i32;
  let nextTag: i32 = (prevTag + 1) & 2147483647;
  let initHead: i64 = ((nextTag as i64) << ((32 as i64))) | ((1 as i64));
  atomicStore<i64>(aPtr + OFF_FREE_HEAD, initHead, ATOMIC_RELEASE);
  atomicStore<i32>(aPtr + OFF_OFFSET, 0, ATOMIC_RELEASE);
}

export function allocBumpNew(): Allocator {
  let a: Allocator = stdAlloc(sizeof(Allocator)) as Allocator;
  a.kind = ALLOC_BUMP;
  a.base = 0;
  a.offset = 0;
  a.cap = 0;
  a.elemSize = 0;
  a.freeHead = 0;
  return a;
}

export function allocStackNew(bufPtr: usize, cap: i32): Allocator {
  let a: Allocator = stdAlloc(sizeof(Allocator)) as Allocator;
  a.kind = ALLOC_STACK;
  a.base = bufPtr;
  a.offset = 0;
  a.cap = 0;
  if (bufPtr != 0 && cap > 0) a.cap = cap;
  a.elemSize = 0;
  a.freeHead = 0;
  return a;
}

export function allocPoolNew(bufPtr: usize, elemSize: i32, count: i32): Allocator {
  let a: Allocator = stdAlloc(sizeof(Allocator)) as Allocator;
  let sz: i32 = (elemSize + 3) & ~3;
  if (elemSize < 4) sz = 4;
  a.kind = ALLOC_POOL;
  a.base = bufPtr;
  a.offset = 0;
  a.cap = 0;
  if (bufPtr != 0 && count > 0 && elemSize > 0) a.cap = count;
  a.elemSize = sz;
  a.freeHead = 0;
  initPoolFreelist(a);
  return a;
}

@unsafe
export function allocAtomicBumpNew(bufPtr: usize, cap: i32): Allocator {
  let aPtr: usize = stdAlloc(sizeof(Allocator));
  let a: Allocator = aPtr as Allocator;
  a.kind = ALLOC_ATOMIC_BUMP;
  a.offset = 0;
  a.cap = 0;
  if (bufPtr != 0 && cap > 0) a.cap = cap;
  a.elemSize = 0;
  atomicStore<usize>(aPtr + OFF_BASE, bufPtr, ATOMIC_RELAXED);
  atomicStore<usize>(aPtr + OFF_FREE_HEAD, (0 as usize), ATOMIC_RELEASE);
  return a;
}

export function allocMtPoolNew(bufPtr: usize, elemSize: i32, count: i32): Allocator {
  let aPtr: usize = stdAlloc(sizeof(Allocator));
  let a: Allocator = aPtr as Allocator;
  let sz: i32 = (elemSize + 7) & ~7;
  if (elemSize < 8) sz = 8;
  let c: i32 = 0;
  if (bufPtr != 0 && count > 0 && elemSize > 0) c = count;
  a.kind = ALLOC_MT_POOL;
  a.offset = 0;
  a.cap = c;
  a.elemSize = sz;
  atomicStore<usize>(aPtr + OFF_BASE, bufPtr, ATOMIC_RELAXED);
  initMtPoolFreelist(aPtr, bufPtr, sz, c);
  return a;
}

@unsafe
export function allocBytes(a: Allocator, bytes: i32): usize {
  let aPtr: usize = a as usize;
  if (aPtr == 0 || bytes <= 0) return 0;
  if (a.kind == ALLOC_BUMP) {
    let p: usize = stdAlloc(bytes);
    a.offset += bytes;
    return p;
  }
  if (a.kind == ALLOC_STACK) {
    if (a.base == 0 || a.cap <= 0) return 0;
    let aligned: i32 = (a.offset + 7) & ~7;
    if (aligned < 0 || aligned > a.cap || bytes > a.cap - aligned) {
      return 0;
    }
    let p: usize = a.base + (aligned as usize);
    a.offset = aligned + bytes;
    zeroMem(p, bytes);
    return p;
  }
  if (a.kind == ALLOC_POOL) {
    if (bytes > a.elemSize || a.freeHead == 0) return 0;
    let p: usize = a.freeHead;
    a.freeHead = load<usize>(p);
    a.offset += a.elemSize;
    zeroMem(p, a.elemSize);
    return p;
  }
  if (a.kind == ALLOC_ATOMIC_BUMP) {
    let base: usize = atomicLoad<usize>(aPtr + OFF_BASE, ATOMIC_RELAXED);
    let cap: i32 = a.cap;
    if (base == 0 || cap <= 0) return 0;
    let alignedSize: i32 = (bytes + 7) & ~7;
    if (alignedSize <= 0 || alignedSize > cap) return 0;
    if (atomicLoad<i32>(aPtr + OFF_OFFSET, ATOMIC_RELAXED) > cap - alignedSize) {
      return 0;
    }
    let prevOff: i32 = atomicAdd<i32>(aPtr + OFF_OFFSET, alignedSize, ATOMIC_RELAXED);
    if (prevOff < 0 || prevOff > cap || alignedSize > cap - prevOff) {
      atomicAdd<i32>(aPtr + OFF_OFFSET, -alignedSize, ATOMIC_RELAXED);
      return 0;
    }
    let p: usize = base + (prevOff as usize);
    zeroMem(p, bytes);
    return p;
  }
  if (a.kind == ALLOC_MT_POOL) {
    if (bytes > a.elemSize) return 0;
    let base: usize = atomicLoad<usize>(aPtr + OFF_BASE, ATOMIC_RELAXED);
    let sz: i32 = a.elemSize;
    let cap: i32 = a.cap;
    if (base == 0 || cap <= 0 || sz < 8) return 0;
    let mask32: i64 = (((1 as i64)) << ((32 as i64))) - ((1 as i64));
    while (true) {
      let head: i64 = atomicLoad<i64>(aPtr + OFF_FREE_HEAD, ATOMIC_ACQUIRE);
      let idx1: i32 = (head & mask32) as i32;
      if (idx1 <= 0 || idx1 > cap) return 0;
      let slot: usize = base + (((idx1 - 1) * sz) as usize);
      let nextIdx1: i32 = atomicLoad<i32>(slot, ATOMIC_RELAXED);
      if (nextIdx1 < 0 || nextIdx1 > cap) continue;
      let tag: i32 = (((head >> ((32 as i64))) as i32) + 1) & 2147483647;
      let nextHead: i64 = ((tag as i64) << ((32 as i64))) | ((nextIdx1 as i64) & mask32);
      let prev: i64 = atomicCas<i64>(aPtr + OFF_FREE_HEAD, head, nextHead, ATOMIC_SEQCST);
      if (prev == head) {
        atomicAdd<i32>(aPtr + OFF_OFFSET, sz, ATOMIC_RELAXED);
        zeroMem(slot, sz);
        return slot;
      }
    }
  }
  return 0;
}

@unsafe
export function allocFree(a: Allocator, ptr: usize): void {
  let aPtr: usize = a as usize;
  if (aPtr == 0 || ptr == 0) return;
  if (a.kind == ALLOC_POOL) {
    if (a.base == 0 || a.cap <= 0 || a.elemSize < 4) return;
    let end: usize = a.base + ((a.cap * a.elemSize) as usize);
    if (ptr < a.base || ptr >= end) return;
    store<usize>(ptr, a.freeHead);
    a.freeHead = ptr;
    if (a.offset >= a.elemSize) {
      a.offset -= a.elemSize;
    }
    return;
  }
  if (a.kind == ALLOC_MT_POOL) {
    let base: usize = atomicLoad<usize>(aPtr + OFF_BASE, ATOMIC_RELAXED);
    let sz: i32 = a.elemSize;
    let cap: i32 = a.cap;
    if (base == 0 || cap <= 0 || sz < 8) return;
    let end: usize = base + ((cap * sz) as usize);
    if (ptr < base || ptr >= end) return;
    let mask32: i64 = (((1 as i64)) << ((32 as i64))) - ((1 as i64));
    let idx0: i32 = ((ptr - base) as i32) / sz;
    let idx1: i32 = idx0 + 1;
    while (true) {
      let head: i64 = atomicLoad<i64>(aPtr + OFF_FREE_HEAD, ATOMIC_ACQUIRE);
      let curIdx1: i32 = (head & mask32) as i32;
      atomicStore<i32>(ptr, curIdx1, ATOMIC_RELAXED);
      let tag: i32 = (((head >> ((32 as i64))) as i32) + 1) & 2147483647;
      let nextHead: i64 = ((tag as i64) << ((32 as i64))) | ((idx1 as i64) & mask32);
      let prev: i64 = atomicCas<i64>(aPtr + OFF_FREE_HEAD, head, nextHead, ATOMIC_SEQCST);
      if (prev == head) {
        atomicAdd<i32>(aPtr + OFF_OFFSET, -sz, ATOMIC_RELAXED);
        return;
      }
    }
  }
}

export function allocReset(a: Allocator): void {
  let aPtr: usize = a as usize;
  if (aPtr == 0) return;
  if (a.kind == ALLOC_BUMP) {
    a.offset = 0;
    return;
  }
  if (a.kind == ALLOC_STACK) {
    a.offset = 0;
    return;
  }
  if (a.kind == ALLOC_POOL) {
    initPoolFreelist(a);
    return;
  }
  if (a.kind == ALLOC_ATOMIC_BUMP) {
    atomicStore<i32>(aPtr + OFF_OFFSET, 0, ATOMIC_RELEASE);
    return;
  }
  if (a.kind == ALLOC_MT_POOL) {
    let base: usize = atomicLoad<usize>(aPtr + OFF_BASE, ATOMIC_RELAXED);
    initMtPoolFreelist(aPtr, base, a.elemSize, a.cap);
  }
}

export function allocUsed(a: Allocator): i32 {
  let aPtr: usize = a as usize;
  if (aPtr == 0) return 0;
  if (a.kind == ALLOC_ATOMIC_BUMP || a.kind == ALLOC_MT_POOL) {
    return atomicLoad<i32>(aPtr + OFF_OFFSET, ATOMIC_ACQUIRE);
  }
  return a.offset;
}

extend Allocator implements ByteAllocator {
  alloc(bytes: i32): usize {
    return allocBytes(this as Allocator, bytes);
  }

  free(ptr: usize): i32 {
    allocFree(this as Allocator, ptr);
    return 0;
  }
}

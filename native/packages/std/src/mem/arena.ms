// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified linear-memory bump allocator (persistent arena + resettable scratch pool).
import { zeroBytes } from "@modelscript/std/mem/bytes";
import { exitProcess, writeStderr } from "@modelscript/std/sys/pal";

// Each chunk starts with a 24-byte header: [prevChunkBase, prevLimit, prevOffset].
// Free chunks store: [nextFreeChunk, chunkLimit].
class BumpPool {
  chunkBase: usize;
  offset: usize;
  limit: usize;
  freeChunk: usize;
  minGrowPages: i32;
  totalAllocated: usize;
}

// Compile-time / annotation placement policy enum for `@alloc(...)`.
export enum Alloc {
  Stack = 1,
  Scratch = 2,
  Arena = 3,
  Heap = 4,
  NoRetain = 5,
  ManualScratch = 6,
}

let gArena: usize = 0;
let gScratch: usize = 0;
let gScratchB: usize = 0;

// Shared low-memory control slots (below the 1024-byte data segment, above WASI scratch 16..256).
// Stored in linear memory rather than WASM globals so they are shared across threads under `--shared-memory`.
const ARENA_GROW_LOCK_ADDR: usize = 512;
const ARENA_OVERFLOW_LOCK_ADDR: usize = 516;
const ARENA_THREAD_TABLE_ADDR: usize = 520;
const MAX_ARENA_THREADS: i32 = 64;
const POOLS_PER_THREAD: i32 = 3; // 0 = arena, 1 = scratch0, 2 = scratch1

function abortOutOfMemory(): void {
  writeStderr("error: out of WASM linear memory\n" as usize, 33);
  exitProcess(1);
}

function acquireGrowLock(): void {
  let lockPtr = ARENA_GROW_LOCK_ADDR as i32*;
  while (atomicCas<i32>(lockPtr, 0, 1, 0) != 0) {}
}

function releaseGrowLock(): void {
  atomicStore<i32>(ARENA_GROW_LOCK_ADDR as i32*, 0, 0);
}

function acquireOverflowLock(): void {
  let lockPtr = ARENA_OVERFLOW_LOCK_ADDR as i32*;
  while (atomicCas<i32>(lockPtr, 0, 1, 0) != 0) {}
}

function releaseOverflowLock(): void {
  atomicStore<i32>(ARENA_OVERFLOW_LOCK_ADDR as i32*, 0, 0);
}

function growMemoryLocked(pages: i32): i32 {
  acquireGrowLock();
  let prevPages = memory.grow(pages);
  releaseGrowLock();
  return prevPages;
}

function isOverflowTid(tid: i32): bool {
  return tid >= MAX_ARENA_THREADS;
}

function threadSlot(tid: i32): i32 {
  if (tid <= 0) return 0;
  if (tid < MAX_ARENA_THREADS) return tid;
  return MAX_ARENA_THREADS;
}

function getThreadTable(createIfMissing: bool): usize {
  let tbl = atomicLoad<i32>(ARENA_THREAD_TABLE_ADDR as i32*, 0) as usize;
  if (tbl != 0 || !createIfMissing) return tbl;
  acquireGrowLock();
  tbl = atomicLoad<i32>(ARENA_THREAD_TABLE_ADDR as i32*, 0) as usize;
  if (tbl == 0) {
    let prevPages = memory.grow(1);
    if (prevPages < 0) {
      releaseGrowLock();
      abortOutOfMemory();
    }
    tbl = (prevPages as usize) << 16;
    atomicStore<i32>(ARENA_THREAD_TABLE_ADDR as i32*, tbl as i32, 0);
  }
  releaseGrowLock();
  return tbl;
}

function getThreadPool(tid: i32, poolKind: i32): usize {
  let tbl = atomicLoad<i32>(ARENA_THREAD_TABLE_ADDR as i32*, 0) as usize;
  if (tbl == 0) return 0;
  let slot = threadSlot(tid);
  let idx = slot * POOLS_PER_THREAD + poolKind;
  let entryAddr = tbl + ((idx * (sizeof(usize) as i32)) as usize);
  return atomicLoad<i32>(entryAddr as i32*, 0) as usize;
}

function setThreadPool(tid: i32, poolKind: i32, poolPtr: usize): void {
  let tbl = getThreadTable(true);
  let slot = threadSlot(tid);
  let idx = slot * POOLS_PER_THREAD + poolKind;
  let entryAddr = tbl + ((idx * (sizeof(usize) as i32)) as usize);
  atomicStore<i32>(entryAddr as i32*, poolPtr as i32, 0);
}

function poolCreate(initPages: i32, minGrowPages: i32): usize {
  let pages = initPages if initPages >= 1 else 1;
  let minGrow = minGrowPages if minGrowPages >= 1 else 1;
  let prevPages = growMemoryLocked(pages);
  if (prevPages < 0) abortOutOfMemory();
  let base = (prevPages as usize) << 16;
  let hdr = base as usize*;
  hdr[0] = 0;
  hdr[1] = 0;
  hdr[2] = 0;
  // Place the BumpPool struct right after the 24-byte chunk header.
  let poolPtr = base + 24;
  let pool = poolPtr as BumpPool;
  pool.chunkBase = base;
  pool.offset = (poolPtr + (sizeof(BumpPool) as usize) + 7) & ~7;
  pool.limit = base + ((pages as usize) << 16);
  pool.freeChunk = 0;
  pool.minGrowPages = minGrow;
  pool.totalAllocated = 0;
  return poolPtr;
}

function poolAllocSlow(poolPtr: usize, bytes: usize, zeroInit: bool): usize {
  let pool = poolPtr as BumpPool;
  let aligned = (pool.offset + 7) & ~7;
  if (aligned < pool.offset) abortOutOfMemory();
  if (bytes <= 0) return aligned;
  let next = aligned + bytes;
  if (next < aligned) abortOutOfMemory();
  if (next > pool.limit) {
    let reused: usize = 0;
    let prevFree: usize = 0;
    let fc = pool.freeChunk;
    while (fc != 0) {
      let fcHdr = fc as usize*;
      let fcLimit = fcHdr[1];
      if (fcLimit >= fc + 24 && bytes <= fcLimit - fc - 24) {
        let nextFree = fcHdr[0];
        if (prevFree == 0) pool.freeChunk = nextFree;
        else (prevFree as usize*)[0] = nextFree;
        reused = fc;
        break;
      }
      prevFree = fc;
      fc = fcHdr[0];
    }
    if (reused != 0) {
      let rHdr = reused as usize*;
      let fcLimit = rHdr[1];
      rHdr[0] = pool.chunkBase;
      rHdr[1] = pool.limit;
      rHdr[2] = pool.offset;
      pool.chunkBase = reused;
      aligned = reused + 24;
      next = aligned + bytes;
      pool.limit = fcLimit;
    } else {
      let neededBytes = next - pool.limit;
      let extraPages = (neededBytes >> 16) as i32;
      if ((neededBytes & 65535) != 0) extraPages += 1;
      let withHdr = bytes + 24;
      if (withHdr < bytes) abortOutOfMemory();
      let minPages = ((withHdr >> 16) as i32) + 1;
      if (extraPages < minPages) extraPages = minPages;
      if (extraPages < pool.minGrowPages) extraPages = pool.minGrowPages;
      let prev = growMemoryLocked(extraPages);
      if (prev < 0) abortOutOfMemory();
      let grownBase = (prev as usize) << 16;
      let grownEnd = grownBase + ((extraPages as usize) << 16);
      if (grownEnd == 0) grownEnd = (~7) as usize;
      else if (grownEnd < grownBase) abortOutOfMemory();
      if (grownBase == pool.limit) {
        pool.limit = grownEnd;
      } else {
        let gHdr = grownBase as usize*;
        gHdr[0] = pool.chunkBase;
        gHdr[1] = pool.limit;
        gHdr[2] = pool.offset;
        pool.chunkBase = grownBase;
        aligned = grownBase + 24;
        next = aligned + bytes;
        pool.limit = grownEnd;
      }
    }
  }
  pool.offset = next;
  pool.totalAllocated = pool.totalAllocated + bytes;
  if (zeroInit) zeroBytes(aligned, bytes);
  return aligned;
}

function poolReset(poolPtr: usize, mark: usize): void {
  if (poolPtr == 0) return;
  let pool = poolPtr as BumpPool;
  let scanBase = pool.chunkBase;
  let scanOff = pool.offset;
  let found = false;
  while (scanBase != 0) {
    let minMark = scanBase + 24;
    if (minMark == poolPtr) minMark = (poolPtr + (sizeof(BumpPool) as usize) + 7) & ~7;
    if (mark >= minMark && mark <= scanOff) {
      found = true;
      break;
    }
    let hdr = scanBase as usize*;
    scanBase = hdr[0];
    scanOff = hdr[2];
  }
  if (!found) return;
  let curBase = pool.chunkBase;
  let curLimit = pool.limit;
  let curOff = pool.offset;
  while (curBase != 0) {
    let minMark = curBase + 24;
    if (minMark == poolPtr) minMark = (poolPtr + (sizeof(BumpPool) as usize) + 7) & ~7;
    if (mark >= minMark && mark <= curOff) {
      pool.chunkBase = curBase;
      pool.limit = curLimit;
      pool.offset = mark;
      return;
    }
    let hdr = curBase as usize*;
    let prevBase = hdr[0];
    let prevLimit = hdr[1];
    let prevOff = hdr[2];
    hdr[0] = pool.freeChunk;
    hdr[1] = curLimit;
    pool.freeChunk = curBase;
    curBase = prevBase;
    curLimit = prevLimit;
    curOff = prevOff;
  }
}

export function arenaThreadInit(pages: i32): void {
  let tid = threadId();
  if (tid <= 0) {
    if (gArena != 0) return;
    let p = poolCreate(pages, 16);
    gArena = p;
    setThreadPool(0, 0, p);
    return;
  }
  if (isOverflowTid(tid)) {
    acquireOverflowLock();
    if (getThreadPool(tid, 0) == 0) {
      setThreadPool(tid, 0, poolCreate(pages, 16));
    }
    releaseOverflowLock();
    return;
  }
  if (getThreadPool(tid, 0) != 0) return;
  setThreadPool(tid, 0, poolCreate(pages, 16));
}

export function arenaInit(pages: i32): void {
  arenaThreadInit(pages);
}

export function arenaMark(): usize {
  let tid = threadId();
  if (tid <= 0) {
    if (gArena == 0) {
      let p = poolCreate(32, 16);
      gArena = p;
      setThreadPool(0, 0, p);
    }
    return (gArena as BumpPool).offset;
  }
  if (isOverflowTid(tid)) {
    acquireOverflowLock();
    let poolPtr = getThreadPool(tid, 0);
    if (poolPtr == 0) {
      poolPtr = poolCreate(32, 16);
      setThreadPool(tid, 0, poolPtr);
    }
    let off = (poolPtr as BumpPool).offset;
    releaseOverflowLock();
    return off;
  }
  let poolPtr = getThreadPool(tid, 0);
  if (poolPtr == 0) {
    poolPtr = poolCreate(32, 16);
    setThreadPool(tid, 0, poolPtr);
  }
  return (poolPtr as BumpPool).offset;
}

export function arenaReset(mark: usize): void {
  let tid = threadId();
  if (isOverflowTid(tid)) {
    acquireOverflowLock();
    poolReset(getThreadPool(tid, 0), mark);
    releaseOverflowLock();
    return;
  }
  let poolPtr = gArena if tid <= 0 else getThreadPool(tid, 0);
  poolReset(poolPtr, mark);
}

export function alloc(bytes: usize): usize {
  let tid = threadId();
  if (isOverflowTid(tid)) {
    acquireOverflowLock();
    let poolPtr = getThreadPool(tid, 0);
    if (poolPtr == 0) {
      poolPtr = poolCreate(32, 16);
      setThreadPool(tid, 0, poolPtr);
    }
    let res = poolAllocSlow(poolPtr, bytes, true);
    releaseOverflowLock();
    return res;
  }
  let poolPtr = gArena if tid <= 0 else getThreadPool(tid, 0);
  if (poolPtr != 0 && bytes > 0) {
    let pool = poolPtr as BumpPool;
    let aligned = (pool.offset + 7) & ~7;
    let next = aligned + bytes;
    if (aligned >= pool.offset && next >= aligned && next <= pool.limit) {
      pool.offset = next;
      pool.totalAllocated = pool.totalAllocated + bytes;
      let p = aligned;
      while (next - p >= 8) {
        (p as u64*)[0] = 0 as u64;
        p += 8;
      }
      while (p < next) {
        (p as u8*)[0] = 0u8;
        p += 1;
      }
      return aligned;
    }
  }
  if (poolPtr == 0) {
    poolPtr = poolCreate(32, 16);
    if (tid <= 0) {
      gArena = poolPtr;
      setThreadPool(0, 0, poolPtr);
    } else {
      setThreadPool(tid, 0, poolPtr);
    }
  }
  return poolAllocSlow(poolPtr, bytes, true);
}

export function allocUninit(bytes: usize): usize {
  let tid = threadId();
  if (isOverflowTid(tid)) {
    acquireOverflowLock();
    let poolPtr = getThreadPool(tid, 0);
    if (poolPtr == 0) {
      poolPtr = poolCreate(32, 16);
      setThreadPool(tid, 0, poolPtr);
    }
    let res = poolAllocSlow(poolPtr, bytes, false);
    releaseOverflowLock();
    return res;
  }
  let poolPtr = gArena if tid <= 0 else getThreadPool(tid, 0);
  if (poolPtr != 0 && bytes > 0) {
    let pool = poolPtr as BumpPool;
    let aligned = (pool.offset + 7) & ~7;
    let next = aligned + bytes;
    if (aligned >= pool.offset && next >= aligned && next <= pool.limit) {
      pool.offset = next;
      pool.totalAllocated = pool.totalAllocated + bytes;
      return aligned;
    }
  }
  if (poolPtr == 0) {
    poolPtr = poolCreate(32, 16);
    if (tid <= 0) {
      gArena = poolPtr;
      setThreadPool(0, 0, poolPtr);
    } else {
      setThreadPool(tid, 0, poolPtr);
    }
  }
  return poolAllocSlow(poolPtr, bytes, false);
}

function getScratchPoolForTid(tid: i32, poolId: i32): usize {
  if (tid <= 0) {
    if (poolId == 1) {
      if (gScratchB == 0) {
        let p = poolCreate(16, 4);
        gScratchB = p;
        setThreadPool(0, 2, p);
      }
      return gScratchB;
    }
    if (gScratch == 0) {
      let p = poolCreate(16, 4);
      gScratch = p;
      setThreadPool(0, 1, p);
    }
    return gScratch;
  }
  let kind = 2 if poolId == 1 else 1;
  let poolPtr = getThreadPool(tid, kind);
  if (poolPtr == 0) {
    poolPtr = poolCreate(16, 4);
    setThreadPool(tid, kind, poolPtr);
  }
  return poolPtr;
}

export function scratchMarkPool(poolId: i32): usize {
  let tid = threadId();
  if (isOverflowTid(tid)) {
    acquireOverflowLock();
    let off = (getScratchPoolForTid(tid, poolId) as BumpPool).offset;
    releaseOverflowLock();
    return off;
  }
  return (getScratchPoolForTid(tid, poolId) as BumpPool).offset;
}

export function scratchAllocPool(poolId: i32, bytes: usize): usize {
  let tid = threadId();
  if (isOverflowTid(tid)) {
    acquireOverflowLock();
    let poolPtr = getScratchPoolForTid(tid, poolId);
    let res = poolAllocSlow(poolPtr, bytes, true);
    releaseOverflowLock();
    return res;
  }
  let poolPtr = getScratchPoolForTid(tid, poolId);
  if (bytes > 0) {
    let pool = poolPtr as BumpPool;
    let aligned = (pool.offset + 7) & ~7;
    let next = aligned + bytes;
    if (aligned >= pool.offset && next >= aligned && next <= pool.limit) {
      pool.offset = next;
      pool.totalAllocated = pool.totalAllocated + bytes;
      let p = aligned;
      while (next - p >= 8) {
        (p as u64*)[0] = 0 as u64;
        p += 8;
      }
      while (p < next) {
        (p as u8*)[0] = 0u8;
        p += 1;
      }
      return aligned;
    }
  }
  return poolAllocSlow(poolPtr, bytes, true);
}

export function scratchAllocPoolUninit(poolId: i32, bytes: usize): usize {
  let tid = threadId();
  if (isOverflowTid(tid)) {
    acquireOverflowLock();
    let poolPtr = getScratchPoolForTid(tid, poolId);
    let res = poolAllocSlow(poolPtr, bytes, false);
    releaseOverflowLock();
    return res;
  }
  let poolPtr = getScratchPoolForTid(tid, poolId);
  if (bytes > 0) {
    let pool = poolPtr as BumpPool;
    let aligned = (pool.offset + 7) & ~7;
    let next = aligned + bytes;
    if (aligned >= pool.offset && next >= aligned && next <= pool.limit) {
      pool.offset = next;
      pool.totalAllocated = pool.totalAllocated + bytes;
      return aligned;
    }
  }
  return poolAllocSlow(poolPtr, bytes, false);
}

export function scratchResetPool(poolId: i32, mark: usize): void {
  let tid = threadId();
  if (tid <= 0) {
    if (poolId == 1) {
      poolReset(gScratchB, mark);
      return;
    }
    poolReset(gScratch, mark);
    return;
  }
  let kind = 2 if poolId == 1 else 1;
  if (isOverflowTid(tid)) {
    acquireOverflowLock();
    poolReset(getThreadPool(tid, kind), mark);
    releaseOverflowLock();
    return;
  }
  poolReset(getThreadPool(tid, kind), mark);
}

export function allocInPool(poolId: i32, bytes: usize): usize {
  if (poolId == 1) return scratchAllocPool(1, bytes);
  if (poolId == 0) return scratchAllocPool(0, bytes);
  return alloc(bytes);
}

export function allocInPoolUninit(poolId: i32, bytes: usize): usize {
  if (poolId == 1) return scratchAllocPoolUninit(1, bytes);
  if (poolId == 0) return scratchAllocPoolUninit(0, bytes);
  return allocUninit(bytes);
}

export function scratchMark(): usize {
  return scratchMarkPool(0);
}

export function scratchAlloc(bytes: usize): usize {
  return scratchAllocPool(0, bytes);
}

export function scratchAllocUninit(bytes: usize): usize {
  return scratchAllocPoolUninit(0, bytes);
}

export function scratchReset(mark: usize): void {
  scratchResetPool(0, mark);
}

export function arenaAllocatedBytes(): usize {
  let total: usize = 0;
  let tbl = atomicLoad<i32>(ARENA_THREAD_TABLE_ADDR as i32*, 0) as usize;
  if (tbl != 0) {
    for (let t = 0; t <= MAX_ARENA_THREADS; t += 1) {
      let entryAddr = tbl + (((t * POOLS_PER_THREAD) * (sizeof(usize) as i32)) as usize);
      let p = atomicLoad<i32>(entryAddr as i32*, 0) as usize;
      if (p != 0) total = total + (p as BumpPool).totalAllocated;
    }
  } else if (gArena != 0) {
    total = total + (gArena as BumpPool).totalAllocated;
  }
  return total;
}

export function scratchAllocatedBytes(): usize {
  let total: usize = 0;
  let tbl = atomicLoad<i32>(ARENA_THREAD_TABLE_ADDR as i32*, 0) as usize;
  if (tbl != 0) {
    for (let t = 0; t <= MAX_ARENA_THREADS; t += 1) {
      let s0Addr = tbl + (((t * POOLS_PER_THREAD + 1) * (sizeof(usize) as i32)) as usize);
      let s0 = atomicLoad<i32>(s0Addr as i32*, 0) as usize;
      if (s0 != 0) total = total + (s0 as BumpPool).totalAllocated;
      let s1Addr = tbl + (((t * POOLS_PER_THREAD + 2) * (sizeof(usize) as i32)) as usize);
      let s1 = atomicLoad<i32>(s1Addr as i32*, 0) as usize;
      if (s1 != 0) total = total + (s1 as BumpPool).totalAllocated;
    }
  } else {
    if (gScratch != 0) total = total + (gScratch as BumpPool).totalAllocated;
    if (gScratchB != 0) total = total + (gScratchB as BumpPool).totalAllocated;
  }
  return total;
}

// Allocates `bytes` aligned to `align` (must be a power of two >= 8; non-powers-of-two are rounded up).
export function allocAligned(bytes: usize, align: usize): usize {
  let a = align if align > 8 else 8;
  if ((a & (a - 1)) != 0) {
    let p: usize = 8;
    while (p < a) {
      let doubled = p << 1;
      if (doubled <= p) abortOutOfMemory();
      p = doubled;
    }
    a = p;
  }
  let total = bytes + a;
  if (total < bytes) abortOutOfMemory();
  let raw = alloc(total);
  let mask = a - 1;
  return (raw + mask) & ~mask;
}

// Static allocator policies for `new<Arena> T(...)` and `new<Scratch> T(...)`.
export class Arena {
  static allocate(bytes: usize): usize {
    return alloc(bytes);
  }
}

export class Scratch {
  static allocate(bytes: usize): usize {
    return scratchAlloc(bytes);
  }
}

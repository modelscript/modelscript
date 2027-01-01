// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified linear-memory bump allocator (persistent arena + resettable scratch pool).
import { Closeable } from "@modelscript/std/core/closeable";
import { fillBytes, zeroBytes } from "@modelscript/std/mem/bytes";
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
let gAstPool: usize = 0;
let gPoisonOnReset: bool = false;

// Opt-in debug poisoning: fills rewound scratch/arena bytes with 0xDD on reset to surface UAF early.
export function setScratchPoisonOnReset(enabled: bool): void {
  gPoisonOnReset = enabled;
}

// Shared low-memory control slots (below the 1024-byte data segment, above WASI scratch 16..256).
// Stored in linear memory rather than WASM globals so they are shared across threads under `--shared-memory`.
// `heap.ms` uses slots 528 and 536; keep 512..527 owned by `arena.ms`.
const ARENA_GROW_LOCK_ADDR: usize = 512;
const ARENA_OVERFLOW_LOCK_ADDR: usize = 516;
const ARENA_THREAD_TABLE_ADDR: usize = 520;
const ARENA_SPIN_LIMIT: i32 = 64;
const THREADS_PER_CHUNK: i32 = 2048; // 2^11 threads per 1-page chunk; chains dynamically beyond 64/2048 threads
const THREAD_CHUNK_SHIFT: i32 = 11;
const THREAD_CHUNK_HEADER_BYTES: usize = 16; // [nextChunk: usize, highWater: i32, pad: i32]
const POOLS_PER_THREAD: i32 = 3; // 0 = arena, 1 = scratch0, 2 = scratch1

function abortOutOfMemory(): void {
  writeStderr("error: out of WASM linear memory\n" as usize, 33);
  exitProcess(1);
}

// Futex-backed lock matching `sync/mutex.ms`: bounded spinning (`threadYield`) then `atomicWait32`
// on contention (`0 = unlocked`, `1 = locked`), and `atomicExchange` + `atomicNotify` on release.
function acquireLock(lockAddr: usize): void {
  unsafe {
    let lockPtr = lockAddr as i32*;
    if (atomicCas<i32>(lockPtr, 0, 1, 0) == 0) return;
    let spins: i32 = 0;
    while (atomicCas<i32>(lockPtr, 0, 1, 0) != 0) {
      if (spins < ARENA_SPIN_LIMIT) {
        spins += 1;
        threadYield();
      } else {
        atomicWait32(lockPtr, 1, -1);
        spins = 0;
      }
    }
  }
}

function releaseLock(lockAddr: usize): void {
  unsafe {
    let lockPtr = lockAddr as i32*;
    if (atomicExchange<i32>(lockPtr, 0, 0) != 0) {
      atomicNotify(lockPtr, 1);
    }
  }
}

function acquireGrowLock(): void {
  acquireLock(ARENA_GROW_LOCK_ADDR);
}

function releaseGrowLock(): void {
  releaseLock(ARENA_GROW_LOCK_ADDR);
}

function acquireOverflowLock(): void {
  acquireLock(ARENA_OVERFLOW_LOCK_ADDR);
}

function releaseOverflowLock(): void {
  releaseLock(ARENA_OVERFLOW_LOCK_ADDR);
}

function growMemoryLocked(pages: i32): i32 {
  acquireGrowLock();
  let prevPages = memory.grow(pages);
  releaseGrowLock();
  return prevPages;
}

function getThreadTable(createIfMissing: bool): usize {
  let tbl: usize = 0;
  unsafe {
    tbl = (atomicLoad<i32>(ARENA_THREAD_TABLE_ADDR as i32*, 0) as u32) as usize;
  }
  if (tbl != 0 || !createIfMissing) return tbl;
  acquireGrowLock();
  unsafe {
    tbl = (atomicLoad<i32>(ARENA_THREAD_TABLE_ADDR as i32*, 0) as u32) as usize;
  }
  if (tbl == 0) {
    let prevPages = memory.grow(1);
    if (prevPages < 0) {
      releaseGrowLock();
      abortOutOfMemory();
    }
    tbl = (prevPages as usize) << 16;
    unsafe {
      atomicStore<i32>(ARENA_THREAD_TABLE_ADDR as i32*, tbl as i32, 0);
    }
  }
  releaseGrowLock();
  return tbl;
}

// Walks (and lazily extends) the append-only linked list of thread-table chunks so existing
// slot addresses never relocate and every thread `tid >= 0` gets dedicated pools with zero overflow lock.
function getThreadChunk(tid: i32, createIfMissing: bool): usize {
  let cur = getThreadTable(createIfMissing);
  if (cur == 0) return 0;
  let norm = tid if tid > 0 else 0;
  let hops = norm >> THREAD_CHUNK_SHIFT;
  let h: i32 = 0;
  while (h < hops) {
    let nxt: usize = 0;
    unsafe {
      nxt = (atomicLoad<i32>(cur as i32*, 0) as u32) as usize;
    }
    if (nxt == 0) {
      if (!createIfMissing) return 0;
      acquireGrowLock();
      unsafe {
        nxt = (atomicLoad<i32>(cur as i32*, 0) as u32) as usize;
      }
      if (nxt == 0) {
        let prevPages = memory.grow(1);
        if (prevPages < 0) {
          releaseGrowLock();
          abortOutOfMemory();
        }
        nxt = (prevPages as usize) << 16;
        unsafe {
          atomicStore<i32>(cur as i32*, nxt as i32, 0);
        }
      }
      releaseGrowLock();
    }
    cur = nxt;
    h += 1;
  }
  return cur;
}

function bumpChunkHighWater(chunk: usize, localSlot: i32): void {
  unsafe {
    let hwPtr = (chunk + 8) as i32*;
    let need = localSlot + 1;
    let cur = atomicLoad<i32>(hwPtr, 0);
    while (cur < need) {
      let prev = atomicCas<i32>(hwPtr, cur, need, 0);
      if (prev == cur) return;
      cur = prev;
    }
  }
}

function getThreadPool(tid: i32, poolKind: i32): usize {
  let chunk = getThreadChunk(tid, false);
  if (chunk == 0) return 0;
  let norm = tid if tid > 0 else 0;
  let slot = norm & (THREADS_PER_CHUNK - 1);
  let idx = slot * POOLS_PER_THREAD + poolKind;
  let entryAddr = chunk + THREAD_CHUNK_HEADER_BYTES + ((idx * (sizeof(usize) as i32)) as usize);
  unsafe {
    return (atomicLoad<i32>(entryAddr as i32*, 0) as u32) as usize;
  }
}

function setThreadPool(tid: i32, poolKind: i32, poolPtr: usize): void {
  let chunk = getThreadChunk(tid, true);
  let norm = tid if tid > 0 else 0;
  let slot = norm & (THREADS_PER_CHUNK - 1);
  let idx = slot * POOLS_PER_THREAD + poolKind;
  let entryAddr = chunk + THREAD_CHUNK_HEADER_BYTES + ((idx * (sizeof(usize) as i32)) as usize);
  unsafe {
    atomicStore<i32>(entryAddr as i32*, poolPtr as i32, 0);
  }
  bumpChunkHighWater(chunk, slot);
}

function poolCreate(initPages: i32, minGrowPages: i32): usize {
  let pages = initPages if initPages >= 1 else 1;
  let minGrow = minGrowPages if minGrowPages >= 1 else 1;
  let prevPages = growMemoryLocked(pages);
  if (prevPages < 0) abortOutOfMemory();
  let base = (prevPages as usize) << 16;
  let poolPtr = base + 24;
  unsafe {
    let hdr = base as usize*;
    hdr[0] = 0;
    hdr[1] = 0;
    hdr[2] = 0;
    // Place the BumpPool struct right after the 24-byte chunk header.
    let pool = poolPtr as BumpPool;
    pool.chunkBase = base;
    pool.offset = (poolPtr + (sizeof(BumpPool) as usize) + 7) & ~7;
    pool.limit = base + ((pages as usize) << 16);
    pool.freeChunk = 0;
    pool.minGrowPages = minGrow;
    pool.totalAllocated = 0;
  }
  return poolPtr;
}

function poolAllocSlow(poolPtr: usize, bytes: usize, zeroInit: bool): usize {
  let aligned: usize = 0;
  unsafe {
    let pool = poolPtr as BumpPool;
    aligned = (pool.offset + 7) & ~7;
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
  }
  if (zeroInit) zeroBytes(aligned, bytes);
  return aligned;
}

function poolReset(poolPtr: usize, mark: usize): void {
  if (poolPtr == 0) return;
  unsafe {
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
        if (gPoisonOnReset && curOff > mark) {
          fillBytes(mark, 0xDDu8, curOff - mark);
        }
        pool.chunkBase = curBase;
        pool.limit = curLimit;
        pool.offset = mark;
        return;
      }
      if (gPoisonOnReset && curOff > minMark) {
        fillBytes(minMark, 0xDDu8, curOff - minMark);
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
    unsafe {
      return (gArena as BumpPool).offset;
    }
  }
  let poolPtr = getThreadPool(tid, 0);
  if (poolPtr == 0) {
    poolPtr = poolCreate(32, 16);
    setThreadPool(tid, 0, poolPtr);
  }
  unsafe {
    return (poolPtr as BumpPool).offset;
  }
}

export function arenaReset(mark: usize): void {
  let tid = threadId();
  let poolPtr = gArena if tid <= 0 else getThreadPool(tid, 0);
  poolReset(poolPtr, mark);
}

export function alloc(bytes: usize): usize {
  let tid = threadId();
  let poolPtr = gArena if tid <= 0 else getThreadPool(tid, 0);
  if (poolPtr != 0 && bytes > 0) {
    unsafe {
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
  let poolPtr = gArena if tid <= 0 else getThreadPool(tid, 0);
  if (poolPtr != 0 && bytes > 0) {
    unsafe {
      let pool = poolPtr as BumpPool;
      let aligned = (pool.offset + 7) & ~7;
      let next = aligned + bytes;
      if (aligned >= pool.offset && next >= aligned && next <= pool.limit) {
        pool.offset = next;
        pool.totalAllocated = pool.totalAllocated + bytes;
        return aligned;
      }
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
  unsafe {
    return (getScratchPoolForTid(tid, poolId) as BumpPool).offset;
  }
}

export function scratchAllocPool(poolId: i32, bytes: usize): usize {
  let tid = threadId();
  let poolPtr = getScratchPoolForTid(tid, poolId);
  if (bytes > 0) {
    unsafe {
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
  }
  return poolAllocSlow(poolPtr, bytes, true);
}

export function scratchAllocPoolUninit(poolId: i32, bytes: usize): usize {
  let tid = threadId();
  let poolPtr = getScratchPoolForTid(tid, poolId);
  if (bytes > 0) {
    unsafe {
      let pool = poolPtr as BumpPool;
      let aligned = (pool.offset + 7) & ~7;
      let next = aligned + bytes;
      if (aligned >= pool.offset && next >= aligned && next <= pool.limit) {
        pool.offset = next;
        pool.totalAllocated = pool.totalAllocated + bytes;
        return aligned;
      }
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

// Pool 2: dedicated resettable bump pool for compiler AST nodes.
export function pool2Init(pages: i32): void {
  if (gAstPool != 0) return;
  gAstPool = poolCreate(pages, 16);
}

export function pool2Alloc(bytes: usize): usize {
  let poolPtr = gAstPool;
  if (poolPtr != 0 && bytes > 0) {
    unsafe {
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
  }
  if (poolPtr == 0) {
    poolPtr = poolCreate(32, 16);
    gAstPool = poolPtr;
  }
  return poolAllocSlow(poolPtr, bytes, true);
}

export function pool2Reset(): void {
  let poolPtr = gAstPool;
  if (poolPtr == 0) return;
  let baseMark = (poolPtr + (sizeof(BumpPool) as usize) + 7) & ~7;
  poolReset(poolPtr, baseMark);
}

export function pool2AllocatedBytes(): usize {
  if (gAstPool == 0) return 0;
  unsafe {
    return (gAstPool as BumpPool).totalAllocated;
  }
}

export function arenaAllocatedBytes(): usize {
  let total: usize = 0;
  unsafe {
    let chunk = (atomicLoad<i32>(ARENA_THREAD_TABLE_ADDR as i32*, 0) as u32) as usize;
    if (chunk != 0) {
      while (chunk != 0) {
        let used = atomicLoad<i32>((chunk + 8) as i32*, 0);
        for (let t = 0; t < used; t += 1) {
          let entryAddr = chunk + THREAD_CHUNK_HEADER_BYTES + (((t * POOLS_PER_THREAD) * (sizeof(usize) as i32)) as usize);
          let p = (atomicLoad<i32>(entryAddr as i32*, 0) as u32) as usize;
          if (p != 0) total = total + (p as BumpPool).totalAllocated;
        }
        chunk = (atomicLoad<i32>(chunk as i32*, 0) as u32) as usize;
      }
    } else if (gArena != 0) {
      total = total + (gArena as BumpPool).totalAllocated;
    }
  }
  return total;
}

export function scratchAllocatedBytes(): usize {
  let total: usize = 0;
  unsafe {
    let chunk = (atomicLoad<i32>(ARENA_THREAD_TABLE_ADDR as i32*, 0) as u32) as usize;
    if (chunk != 0) {
      while (chunk != 0) {
        let used = atomicLoad<i32>((chunk + 8) as i32*, 0);
        for (let t = 0; t < used; t += 1) {
          let s0Addr = chunk + THREAD_CHUNK_HEADER_BYTES + (((t * POOLS_PER_THREAD + 1) * (sizeof(usize) as i32)) as usize);
          let s0 = (atomicLoad<i32>(s0Addr as i32*, 0) as u32) as usize;
          if (s0 != 0) total = total + (s0 as BumpPool).totalAllocated;
          let s1Addr = chunk + THREAD_CHUNK_HEADER_BYTES + (((t * POOLS_PER_THREAD + 2) * (sizeof(usize) as i32)) as usize);
          let s1 = (atomicLoad<i32>(s1Addr as i32*, 0) as u32) as usize;
          if (s1 != 0) total = total + (s1 as BumpPool).totalAllocated;
        }
        chunk = (atomicLoad<i32>(chunk as i32*, 0) as u32) as usize;
      }
    } else {
      if (gScratch != 0) total = total + (gScratch as BumpPool).totalAllocated;
      if (gScratchB != 0) total = total + (gScratchB as BumpPool).totalAllocated;
    }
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

// Static allocator policy for `new<Arena> T(...)` plus an owned, closeable arena instance.
export class Arena implements Closeable {
  private poolPtr: usize;
  private baseOffset: usize;
  private closed: bool;

  constructor(initPages: i32) {
    let p = poolCreate(initPages, 16);
    this.poolPtr = p;
    this.baseOffset = (p + (sizeof(BumpPool) as usize) + 7) & ~7;
    this.closed = false;
  }

  static allocate(bytes: usize): usize {
    return alloc(bytes);
  }

  allocBytes(bytes: usize): usize {
    if (this.closed || this.poolPtr == 0) return 0;
    if (bytes > 0) {
      unsafe {
        let pool = this.poolPtr as BumpPool;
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
    }
    return poolAllocSlow(this.poolPtr, bytes, true);
  }

  allocBytesUninit(bytes: usize): usize {
    if (this.closed || this.poolPtr == 0) return 0;
    if (bytes > 0) {
      unsafe {
        let pool = this.poolPtr as BumpPool;
        let aligned = (pool.offset + 7) & ~7;
        let next = aligned + bytes;
        if (aligned >= pool.offset && next >= aligned && next <= pool.limit) {
          pool.offset = next;
          pool.totalAllocated = pool.totalAllocated + bytes;
          return aligned;
        }
      }
    }
    return poolAllocSlow(this.poolPtr, bytes, false);
  }

  allocBytesAligned(bytes: usize, align: usize): usize {
    if (this.closed || this.poolPtr == 0) return 0;
    let a = align if align > 8 else 8;
    if ((a & (a - 1)) != 0) {
      let p: usize = 8;
      while (p < a) {
        let doubled = p << 1;
        if (doubled <= p) return 0;
        p = doubled;
      }
      a = p;
    }
    let total = bytes + a;
    if (total < bytes) return 0;
    let raw = this.allocBytes(total);
    if (raw == 0) return 0;
    let mask = a - 1;
    return (raw + mask) & ~mask;
  }

  mark(): usize {
    if (this.closed || this.poolPtr == 0) return 0;
    unsafe {
      return (this.poolPtr as BumpPool).offset;
    }
  }

  reset(savedOffset: usize): void {
    if (this.closed || this.poolPtr == 0) return;
    poolReset(this.poolPtr, savedOffset);
  }

  resetAll(): void {
    if (this.closed || this.poolPtr == 0) return;
    poolReset(this.poolPtr, this.baseOffset);
  }

  allocatedBytes(): usize {
    if (this.poolPtr == 0) return 0;
    unsafe {
      return (this.poolPtr as BumpPool).totalAllocated;
    }
  }

  isClosed(): bool {
    return this.closed;
  }

  // Idempotent close: resets owned chunks (poisoning when enabled) and detaches the pool handle.
  close(): void {
    if (this.closed) return;
    this.closed = true;
    let p = this.poolPtr;
    this.poolPtr = 0;
    if (p == 0) return;
    poolReset(p, this.baseOffset);
    unsafe {
      let pool = p as BumpPool;
      pool.chunkBase = 0;
      pool.offset = 0;
      pool.limit = 0;
      pool.freeChunk = 0;
      pool.totalAllocated = 0;
    }
  }
}

export class Scratch {
  static allocate(bytes: usize): usize {
    return scratchAlloc(bytes);
  }
}

// RAII scope guard that snapshots a scratch pool mark on construction and rewinds it on scope exit.
export class ScratchGuard implements Closeable {
  private poolId: i32;
  private mark: usize;
  private active: bool;

  constructor(poolId: i32) {
    this.poolId = poolId;
    this.mark = scratchMarkPool(poolId);
    this.active = true;
  }

  reset(): void {
    if (this.active) {
      this.active = false;
      scratchResetPool(this.poolId, this.mark);
    }
  }

  close(): void {
    this.reset();
  }
}

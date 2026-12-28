// SPDX-License-Identifier: AGPL-3.0-or-later
// Scoped nested bump-region pool built directly over `memory.grow` chunks.
// Zero allocations leak into `arena.ms`.
// Stage-0 compatible (no threadYield/atomicWait32/atomicExchange/atomicNotify, no `?` types).
import { zeroBytes } from "@modelscript/std/mem/bytes";
import { exitProcess, writeStderr } from "@modelscript/std/sys/pal";

// Each chunk starts with a 24-byte header: [prevChunkBase, prevLimit, prevOffset].
// Free chunks store: [nextFreeChunk, chunkLimit].
// Each region mark record stores 4 `usize`s: [savedChunkBase, savedOffset, savedLimit, savedLiveBytes].
class RegionPool {
  chunkBase: usize;
  offset: usize;
  limit: usize;
  freeChunk: usize;
  liveBytes: usize;
  depth: i32;
}

const REGION_CHUNK_HEADER: usize = 24;
const REGION_DEFAULT_PAGES: i32 = 16;
const REGION_MIN_GROW_PAGES: i32 = 4;

// Per-thread region pool table (append-only linked list of 1-page chunks so slot addresses never relocate).
// Header layout: [nextChunk: usize, highWater: i32, pad: i32].
const REGION_THREADS_PER_CHUNK: i32 = 4096;
const REGION_THREAD_SHIFT: i32 = 12;
const REGION_THREAD_CHUNK_HEADER: usize = 16;

// Shared low-memory grow lock slot (above arena.ms 512..527 and heap.ms 528..543).
const REGION_GROW_LOCK_ADDR: usize = 544;
const REGION_SPIN_BACKOFF_MAX: i32 = 64;

let gRegionPool: usize = 0;
let gRegionThreadTable: usize = 0;
let gRegionGlobalFreeChunk: usize = 0;

function abortRegionOom(): void {
  writeStderr("error: out of WASM linear memory in region allocator\n" as usize, 53);
  exitProcess(1);
}

function acquireRegionLock(): void {
  unsafe {
    let lockPtr = REGION_GROW_LOCK_ADDR as i32*;
    if (atomicCas<i32>(lockPtr, 0, 1, 0) == 0) return;
    let backoff: i32 = 1;
    while (atomicCas<i32>(lockPtr, 0, 1, 0) != 0) {
      let i: i32 = 0;
      while (i < backoff && atomicLoad<i32>(lockPtr, 0) != 0) {
        i += 1;
      }
      if (backoff < REGION_SPIN_BACKOFF_MAX) backoff = backoff << 1;
    }
  }
}

function releaseRegionLock(): void {
  unsafe {
    atomicStore<i32>(REGION_GROW_LOCK_ADDR as i32*, 0, 0);
  }
}

function growRegionMemory(pages: i32): i32 {
  acquireRegionLock();
  let prevPages = memory.grow(pages);
  releaseRegionLock();
  return prevPages;
}

function popGlobalFreeChunk(minBytes: usize): usize {
  let reused: usize = 0;
  acquireRegionLock();
  unsafe {
    let prevFree: usize = 0;
    let fc = gRegionGlobalFreeChunk;
    while (fc != 0) {
      let fcHdr = fc as usize*;
      let fcLimit = fcHdr[1];
      if (fcLimit >= fc && (fcLimit - fc) >= minBytes) {
        let nextFree = fcHdr[0];
        if (prevFree == 0) gRegionGlobalFreeChunk = nextFree;
        else (prevFree as usize*)[0] = nextFree;
        reused = fc;
        break;
      }
      prevFree = fc;
      fc = fcHdr[0];
    }
  }
  releaseRegionLock();
  return reused;
}

function getRegionThreadChunk(tid: i32, createIfMissing: bool): usize {
  let tbl = gRegionThreadTable;
  if (tbl == 0) {
    if (!createIfMissing) return 0;
    acquireRegionLock();
    tbl = gRegionThreadTable;
    if (tbl == 0) {
      let prevPages = memory.grow(1);
      if (prevPages < 0) {
        releaseRegionLock();
        abortRegionOom();
      }
      tbl = (prevPages as usize) << 16;
      gRegionThreadTable = tbl;
    }
    releaseRegionLock();
  }
  let cur = tbl;
  let norm = tid if tid > 0 else 0;
  let hops = norm >> REGION_THREAD_SHIFT;
  let h: i32 = 0;
  while (h < hops) {
    let nxt: usize = 0;
    unsafe {
      nxt = (cur as usize*)[0];
    }
    if (nxt == 0) {
      if (!createIfMissing) return 0;
      acquireRegionLock();
      unsafe {
        nxt = (cur as usize*)[0];
      }
      if (nxt == 0) {
        let prevPages = memory.grow(1);
        if (prevPages < 0) {
          releaseRegionLock();
          abortRegionOom();
        }
        nxt = (prevPages as usize) << 16;
        unsafe {
          (cur as usize*)[0] = nxt;
        }
      }
      releaseRegionLock();
    }
    cur = nxt;
    h += 1;
  }
  return cur;
}

function getCurrentRegionPool(): usize {
  let tid = threadId();
  if (tid <= 0) return gRegionPool;
  let chunk = getRegionThreadChunk(tid, false);
  if (chunk == 0) return 0;
  let slot = tid & (REGION_THREADS_PER_CHUNK - 1);
  let entryAddr = chunk + REGION_THREAD_CHUNK_HEADER + ((slot as usize) * (sizeof(usize) as usize));
  unsafe {
    return (entryAddr as usize*)[0];
  }
}

function setCurrentRegionPool(poolPtr: usize): void {
  let tid = threadId();
  if (tid <= 0) {
    gRegionPool = poolPtr;
    return;
  }
  let chunk = getRegionThreadChunk(tid, true);
  let slot = tid & (REGION_THREADS_PER_CHUNK - 1);
  let entryAddr = chunk + REGION_THREAD_CHUNK_HEADER + ((slot as usize) * (sizeof(usize) as usize));
  unsafe {
    (entryAddr as usize*)[0] = poolPtr;
    let hwPtr = (chunk + 8) as i32*;
    let need = slot + 1;
    let cur = atomicLoad<i32>(hwPtr, 0);
    while (cur < need) {
      let prev = atomicCas<i32>(hwPtr, cur, need, 0);
      if (prev == cur) break;
      cur = prev;
    }
  }
}

function regionPoolCreate(): usize {
  let minNeeded = REGION_CHUNK_HEADER + (sizeof(RegionPool) as usize) + 64;
  let base = popGlobalFreeChunk(minNeeded);
  let chunkEnd: usize = 0;
  if (base != 0) {
    unsafe {
      chunkEnd = (base as usize*)[1];
    }
  } else {
    let pages = REGION_DEFAULT_PAGES;
    let prevPages = growRegionMemory(pages);
    if (prevPages < 0) abortRegionOom();
    base = (prevPages as usize) << 16;
    chunkEnd = base + ((pages as usize) << 16);
  }
  let poolPtr = base + REGION_CHUNK_HEADER;
  unsafe {
    let hdr = base as usize*;
    hdr[0] = 0;
    hdr[1] = 0;
    hdr[2] = 0;
    let pool = poolPtr as RegionPool;
    pool.chunkBase = base;
    pool.offset = (poolPtr + (sizeof(RegionPool) as usize) + 7) & ~7;
    pool.limit = chunkEnd;
    pool.freeChunk = 0;
    pool.liveBytes = 0;
    pool.depth = 0;
  }
  return poolPtr;
}

function ensureRegionPool(): usize {
  let poolPtr = getCurrentRegionPool();
  if (poolPtr == 0) {
    poolPtr = regionPoolCreate();
    setCurrentRegionPool(poolPtr);
  }
  return poolPtr;
}

// Creates an independent bump-region pool not attached to any thread.
// Pair with `regionSwapCurrent` / `regionDestroyDetached` for task- or request-scoped lifetimes.
export function regionCreateDetached(): usize {
  return regionPoolCreate();
}

// Reclaims a detached region pool and all its chunks into the shared free-chunk list.
// Safe to call with `0` or an already-destroyed pool pointer.
export function regionDestroyDetached(poolPtr: usize): void {
  if (poolPtr == 0) return;
  if (getCurrentRegionPool() == poolPtr) {
    setCurrentRegionPool(0);
  }
  acquireRegionLock();
  unsafe {
    let pool = poolPtr as RegionPool;
    let curBase = pool.chunkBase;
    if (curBase == 0) {
      releaseRegionLock();
      return;
    }
    let curLimit = pool.limit;
    let localFree = pool.freeChunk;
    pool.chunkBase = 0;
    pool.offset = 0;
    pool.limit = 0;
    pool.freeChunk = 0;
    pool.liveBytes = 0;
    pool.depth = 0;

    while (curBase != 0) {
      let hdr = curBase as usize*;
      let prevBase = hdr[0];
      let prevLimit = hdr[1];
      if (curLimit > curBase + REGION_CHUNK_HEADER) {
        hdr[0] = gRegionGlobalFreeChunk;
        hdr[1] = curLimit;
        gRegionGlobalFreeChunk = curBase;
      }
      curBase = prevBase;
      curLimit = prevLimit;
    }

    let fc = localFree;
    while (fc != 0) {
      let fHdr = fc as usize*;
      let nextFree = fHdr[0];
      let fcLimit = fHdr[1];
      if (fcLimit > fc + REGION_CHUNK_HEADER) {
        fHdr[0] = gRegionGlobalFreeChunk;
        fHdr[1] = fcLimit;
        gRegionGlobalFreeChunk = fc;
      }
      fc = nextFree;
    }
  }
  releaseRegionLock();
}

// Swaps the current thread's active region pool pointer and returns the previous one.
export function regionSwapCurrent(poolPtr: usize): usize {
  let prev = getCurrentRegionPool();
  setCurrentRegionPool(poolPtr);
  return prev;
}

function regionPoolAllocSlow(poolPtr: usize, bytes: usize, zeroInit: bool, countLive: bool): usize {
  let aligned: usize = 0;
  unsafe {
    let pool = poolPtr as RegionPool;
    aligned = (pool.offset + 7) & ~7;
    if (aligned < pool.offset) abortRegionOom();
    if (bytes == 0) return aligned;
    let next = aligned + bytes;
    if (next < aligned) abortRegionOom();
    if (next > pool.limit) {
      let reused: usize = 0;
      let prevFree: usize = 0;
      let fc = pool.freeChunk;
      while (fc != 0) {
        let fcHdr = fc as usize*;
        let fcLimit = fcHdr[1];
        if (fcLimit >= fc + REGION_CHUNK_HEADER && bytes <= fcLimit - fc - REGION_CHUNK_HEADER) {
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
        aligned = reused + REGION_CHUNK_HEADER;
        next = aligned + bytes;
        pool.limit = fcLimit;
      } else {
        let withHdr = bytes + REGION_CHUNK_HEADER;
        if (withHdr < bytes) abortRegionOom();
        let globalReused = popGlobalFreeChunk(withHdr);
        if (globalReused != 0) {
          let gHdr = globalReused as usize*;
          let fcLimit = gHdr[1];
          gHdr[0] = pool.chunkBase;
          gHdr[1] = pool.limit;
          gHdr[2] = pool.offset;
          pool.chunkBase = globalReused;
          aligned = globalReused + REGION_CHUNK_HEADER;
          next = aligned + bytes;
          pool.limit = fcLimit;
        } else {
          let neededBytes = next - pool.limit;
          let extraPages = (neededBytes >> 16) as i32;
          if ((neededBytes & 65535) != 0) extraPages += 1;
          let minPages = ((withHdr >> 16) as i32) + 1;
          if (extraPages < minPages) extraPages = minPages;
          if (extraPages < REGION_MIN_GROW_PAGES) extraPages = REGION_MIN_GROW_PAGES;
          let prev = growRegionMemory(extraPages);
          if (prev < 0) abortRegionOom();
          let grownBase = (prev as usize) << 16;
          let grownEnd = grownBase + ((extraPages as usize) << 16);
          if (grownEnd == 0) grownEnd = (~7) as usize;
          else if (grownEnd < grownBase) abortRegionOom();
          let gHdr = grownBase as usize*;
          gHdr[0] = pool.chunkBase;
          gHdr[1] = pool.limit;
          gHdr[2] = pool.offset;
          pool.chunkBase = grownBase;
          aligned = grownBase + REGION_CHUNK_HEADER;
          next = aligned + bytes;
          pool.limit = grownEnd;
        }
      }
    }
    pool.offset = next;
    if (countLive) {
      pool.liveBytes = pool.liveBytes + bytes;
    }
  }
  if (zeroInit) zeroBytes(aligned, bytes);
  return aligned;
}

export function regionEnter(): usize {
  let poolPtr = ensureRegionPool();
  let savedBase: usize = 0;
  let savedOff: usize = 0;
  let savedLim: usize = 0;
  let savedLive: usize = 0;
  let markSize = (sizeof(usize) as usize) * 4;
  let markAddr: usize = 0;
  unsafe {
    let pool = poolPtr as RegionPool;
    savedBase = pool.chunkBase;
    savedOff = pool.offset;
    savedLim = pool.limit;
    savedLive = pool.liveBytes;
    let aligned = (pool.offset + 7) & ~7;
    let next = aligned + markSize;
    if (aligned >= pool.offset && next >= aligned && next <= pool.limit) {
      pool.offset = next;
      markAddr = aligned;
    } else {
      markAddr = regionPoolAllocSlow(poolPtr, markSize, false, false);
    }
    let m = markAddr as usize*;
    m[0] = savedBase;
    m[1] = savedOff;
    m[2] = savedLim;
    m[3] = savedLive;
    pool.depth = pool.depth + 1;
  }
  return markAddr;
}

export function regionExit(mark: usize): void {
  let poolPtr = getCurrentRegionPool();
  if (poolPtr == 0 || mark == 0) return;
  unsafe {
    let pool = poolPtr as RegionPool;
    let m = mark as usize*;
    let savedBase = m[0];
    let savedOff = m[1];
    let savedLim = m[2];
    let savedLive = m[3];

    // Validate savedBase belongs to the active chunk chain before popping.
    let scan = pool.chunkBase;
    let found = false;
    while (scan != 0) {
      if (scan == savedBase) {
        found = true;
        break;
      }
      let sHdr = scan as usize*;
      scan = sHdr[0];
    }
    if (!found) return;

    // Return popped chunks to the free-chunk list in O(1) per chunk.
    let curBase = pool.chunkBase;
    let curLimit = pool.limit;
    while (curBase != savedBase && curBase != 0) {
      let hdr = curBase as usize*;
      let prevBase = hdr[0];
      let prevLimit = hdr[1];
      hdr[0] = pool.freeChunk;
      hdr[1] = curLimit;
      pool.freeChunk = curBase;
      curBase = prevBase;
      curLimit = prevLimit;
    }
    pool.chunkBase = savedBase;
    pool.offset = savedOff;
    pool.limit = savedLim;
    pool.liveBytes = savedLive;
    if (pool.depth > 0) pool.depth = pool.depth - 1;
  }
}

export function regionAlloc(bytes: usize): usize {
  let poolPtr = ensureRegionPool();
  if (bytes > 0) {
    unsafe {
      let pool = poolPtr as RegionPool;
      let aligned = (pool.offset + 7) & ~7;
      let next = aligned + bytes;
      if (aligned >= pool.offset && next >= aligned && next <= pool.limit) {
        pool.offset = next;
        pool.liveBytes = pool.liveBytes + bytes;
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
  return regionPoolAllocSlow(poolPtr, bytes, true, true);
}

export function regionAllocUninit(bytes: usize): usize {
  let poolPtr = ensureRegionPool();
  if (bytes > 0) {
    unsafe {
      let pool = poolPtr as RegionPool;
      let aligned = (pool.offset + 7) & ~7;
      let next = aligned + bytes;
      if (aligned >= pool.offset && next >= aligned && next <= pool.limit) {
        pool.offset = next;
        pool.liveBytes = pool.liveBytes + bytes;
        return aligned;
      }
    }
  }
  return regionPoolAllocSlow(poolPtr, bytes, false, true);
}

export function regionAllocatedBytes(): usize {
  let poolPtr = getCurrentRegionPool();
  if (poolPtr == 0) return 0;
  unsafe {
    return (poolPtr as RegionPool).liveBytes;
  }
}

export function regionActiveDepth(): i32 {
  let poolPtr = getCurrentRegionPool();
  if (poolPtr == 0) return 0;
  unsafe {
    return (poolPtr as RegionPool).depth;
  }
}

// RAII scope guard that enters a nested bump region on construction and exits it on scope exit.
@local
@resource
export class RegionGuard {
  private mark: usize;
  private active: bool;

  constructor() {
    this.mark = regionEnter();
    this.active = true;
  }

  alloc(bytes: usize): usize {
    return regionAlloc(bytes);
  }

  allocUninit(bytes: usize): usize {
    return regionAllocUninit(bytes);
  }

  @closes
  dispose(): void {
    if (this.active) {
      this.active = false;
      regionExit(this.mark);
    }
  }
}

// RAII scoped bump-region handle over `regionEnter` / `regionExit`.
@local
@resource
export class Region {
  private mark: usize;
  private active: bool;

  constructor() {
    this.mark = regionEnter();
    this.active = true;
  }

  alloc(bytes: usize): usize {
    return regionAlloc(bytes);
  }

  allocUninit(bytes: usize): usize {
    return regionAllocUninit(bytes);
  }

  allocatedBytes(): usize {
    return regionAllocatedBytes();
  }

  depth(): i32 {
    return regionActiveDepth();
  }

  isActive(): bool {
    return this.active;
  }

  @closes
  dispose(): void {
    if (this.active) {
      this.active = false;
      regionExit(this.mark);
    }
  }
}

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
}

let gArena: usize = 0;
let gScratch: usize = 0;
let gScratchB: usize = 0;

function abortOutOfMemory(): void {
  writeStderr("error: out of WASM linear memory\n" as usize, 33);
  exitProcess(1);
}

function poolCreate(initPages: i32, minGrowPages: i32): usize {
  let prevPages = memory.grow(initPages);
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
  pool.limit = base + ((initPages as usize) << 16);
  pool.freeChunk = 0;
  pool.minGrowPages = minGrowPages;
  pool.totalAllocated = 0;
  return poolPtr;
}

function poolAllocSlow(poolPtr: usize, bytes: usize, zeroInit: bool): usize {
  let pool = poolPtr as BumpPool;
  let aligned = (pool.offset + 7) & ~7;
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
      if (fc + 24 + bytes <= fcLimit) {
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
      let minPages = ((bytes + 24) >> 16) + 1;
      if (extraPages < minPages) extraPages = minPages;
      if (extraPages < pool.minGrowPages) extraPages = pool.minGrowPages;
      let prev = memory.grow(extraPages);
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

export function arenaInit(pages: i32): void {
  if (gArena != 0) return;
  gArena = poolCreate(pages, 16);
}

export function arenaMark(): usize {
  if (gArena == 0) arenaInit(32);
  return (gArena as BumpPool).offset;
}

export function arenaReset(mark: usize): void {
  poolReset(gArena, mark);
}

export function alloc(bytes: usize): usize {
  if (gArena != 0 && bytes > 0) {
    let pool = gArena as BumpPool;
    let aligned = (pool.offset + 7) & ~7;
    let next = aligned + bytes;
    if (next >= aligned && next <= pool.limit) {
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
  if (gArena == 0) arenaInit(32);
  return poolAllocSlow(gArena, bytes, true);
}

export function allocUninit(bytes: usize): usize {
  if (gArena != 0 && bytes > 0) {
    let pool = gArena as BumpPool;
    let aligned = (pool.offset + 7) & ~7;
    let next = aligned + bytes;
    if (next >= aligned && next <= pool.limit) {
      pool.offset = next;
      pool.totalAllocated = pool.totalAllocated + bytes;
      return aligned;
    }
  }
  if (gArena == 0) arenaInit(32);
  return poolAllocSlow(gArena, bytes, false);
}

function getScratchPool(poolId: i32): usize {
  if (poolId == 1) {
    if (gScratchB == 0) gScratchB = poolCreate(16, 4);
    return gScratchB;
  }
  if (gScratch == 0) gScratch = poolCreate(16, 4);
  return gScratch;
}

export function scratchMarkPool(poolId: i32): usize {
  return (getScratchPool(poolId) as BumpPool).offset;
}

export function scratchAllocPool(poolId: i32, bytes: usize): usize {
  let poolPtr = getScratchPool(poolId);
  if (bytes > 0) {
    let pool = poolPtr as BumpPool;
    let aligned = (pool.offset + 7) & ~7;
    let next = aligned + bytes;
    if (next >= aligned && next <= pool.limit) {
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
  let poolPtr = getScratchPool(poolId);
  if (bytes > 0) {
    let pool = poolPtr as BumpPool;
    let aligned = (pool.offset + 7) & ~7;
    let next = aligned + bytes;
    if (next >= aligned && next <= pool.limit) {
      pool.offset = next;
      pool.totalAllocated = pool.totalAllocated + bytes;
      return aligned;
    }
  }
  return poolAllocSlow(poolPtr, bytes, false);
}

export function scratchResetPool(poolId: i32, mark: usize): void {
  if (poolId == 1) {
    poolReset(gScratchB, mark);
    return;
  }
  poolReset(gScratch, mark);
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
  poolReset(gScratch, mark);
}

export function arenaAllocatedBytes(): usize {
  if (gArena == 0) return 0;
  return (gArena as BumpPool).totalAllocated;
}

export function scratchAllocatedBytes(): usize {
  let total: usize = 0;
  if (gScratch != 0) total = total + (gScratch as BumpPool).totalAllocated;
  if (gScratchB != 0) total = total + (gScratchB as BumpPool).totalAllocated;
  return total;
}

// Allocates `bytes` aligned to `align` (must be a power of two >= 8).
export function allocAligned(bytes: usize, align: usize): usize {
  let a = align if align > 8 else 8;
  let raw = alloc(bytes + a);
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

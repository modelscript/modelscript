// SPDX-License-Identifier: AGPL-3.0-or-later

import { atomicChunkAlloc, atomicChunkFree, UnmanagedUint32Array } from "../core/array";
import { UnmanagedMap64 } from "../core/hashmap";

export const INPUT_BUFFER_SIZE: u32 = 64 * 1024;
export const INITIAL_CHUNK_DIR_CAP: u32 = 256;
export const AST_CHUNK_SIZE: u32 = 256 * 1024;
export const PAGE_STAMP_CAPACITY: u32 = 65536;
export const AST_SLAB_CHUNKS: u32 = 2;

/**
 * Shared State Header shared across worker threads via SharedArrayBuffer.
 */
@unmanaged
export class SharedState {
  gen1_chunks: UnmanagedUint32Array;
  gen1_chunk_count: u32;
  gen1_active_chunk: u32;
  gen1_offset: u32;
  gen1_endLimit: u32;
  arenaOffset: u32;
  gen0_chunks: UnmanagedUint32Array;
  gen0_chunk_count: u32;
  gen0_active_chunk: u32;
  gen0_offset: u32;
  gen0_endLimit: u32;
  gen2_chunks: UnmanagedUint32Array;
  gen2_chunk_count: u32;
  gen2_active_chunk: u32;
  gen2_offset: u32;
  gen2_endLimit: u32;
  activeGeneration: u8;
  allocCount: u32;
  freeNodeHead: u32;
  fatPaddingArenaPtr: UnmanagedUint32Array;
  fatPaddingCount: u32;
  arenaBuffer: u32;
  currentInputBufferSize: u32;
  activeRootCount: u32;
  activeRootsPtr: UnmanagedUint32Array;
  activeRootsCapacity: u32;
  gcStackPtr: UnmanagedUint32Array;
  gcStackCapacity: u32;
  allocLock: u32;
  pageStampTable: UnmanagedUint32Array;
  chunkSequence: u32;
  parseStartSeq: u32;
  parseStartOffset: u32;
  gen0_chunk_cap: u32;
  gen1_chunk_cap: u32;
  gen2_chunk_cap: u32;
  freeChunkHead: u32;
  freeChunkCount: u32;
  activeDocChunkCount: u32;
  docActiveChunk: UnmanagedMap64;
  docActiveOffset: UnmanagedMap64;
  docChunkHead: UnmanagedMap64;

  @inline atomicAddOffset(amount: u32): u32 {
    let offsetField =
      this.activeGeneration == 0
        ? offsetof<SharedState>("gen0_offset")
        : this.activeGeneration == 1
          ? offsetof<SharedState>("gen1_offset")
          : offsetof<SharedState>("gen2_offset");
    let ptrLoc = changetype<usize>(this) + offsetField;
    return atomic.add<u32>(ptrLoc, amount);
  }

  @inline atomicLoadOffset(): u32 {
    let offsetField =
      this.activeGeneration == 0
        ? offsetof<SharedState>("gen0_offset")
        : this.activeGeneration == 1
          ? offsetof<SharedState>("gen1_offset")
          : offsetof<SharedState>("gen2_offset");
    let ptrLoc = changetype<usize>(this) + offsetField;
    return atomic.load<u32>(ptrLoc);
  }

  @inline atomicStoreOffset(val: u32): void {
    let offsetField =
      this.activeGeneration == 0
        ? offsetof<SharedState>("gen0_offset")
        : this.activeGeneration == 1
          ? offsetof<SharedState>("gen1_offset")
          : offsetof<SharedState>("gen2_offset");
    let ptrLoc = changetype<usize>(this) + offsetField;
    atomic.store<u32>(ptrLoc, val);
  }

  @inline atomicAddInputBuffer(amount: u32): u32 {
    let ptrLoc = changetype<usize>(this) + offsetof<SharedState>("currentInputBufferSize");
    return atomic.add<u32>(ptrLoc, amount);
  }

  @inline atomicLoadInputBuffer(): u32 {
    let ptrLoc = changetype<usize>(this) + offsetof<SharedState>("currentInputBufferSize");
    return atomic.load<u32>(ptrLoc);
  }

  @inline acquireLock(): void {
    let lockLoc = changetype<usize>(this) + offsetof<SharedState>("allocLock");
    while (atomic.cmpxchg<u32>(lockLoc, 0, 1) != 0) {
      /* spin */
    }
  }

  @inline releaseLock(): void {
    let lockLoc = changetype<usize>(this) + offsetof<SharedState>("allocLock");
    atomic.store<u32>(lockLoc, 0);
  }
}

let global_shared_ptr: u32 = 0;

/**
 * Retrieves the shared cross-worker memory state.
 */
export function S(): SharedState {
  if (global_shared_ptr == 0) {
    let newPtr = atomicChunkAlloc(512);
    memory.fill(newPtr as usize, 0, 512);
    global_shared_ptr = newPtr;

    let state = changetype<SharedState>(newPtr);
    state.pageStampTable = changetype<UnmanagedUint32Array>(atomicChunkAlloc(65536 * 4));
    state.chunkSequence = 1;
    state.parseStartSeq = 0;
    state.parseStartOffset = 0;

    state.currentInputBufferSize = INPUT_BUFFER_SIZE;
    state.arenaBuffer = atomicChunkAlloc(state.currentInputBufferSize);
    state.gen1_chunks = changetype<UnmanagedUint32Array>(atomicChunkAlloc(INITIAL_CHUNK_DIR_CAP * 4));
    state.gen1_chunk_cap = INITIAL_CHUNK_DIR_CAP;
    state.gen1_chunk_count = 1;
    let c1 = allocAlignedAstChunk();
    state.gen1_chunks[0] = c1;
    state.gen1_offset = c1;
    state.gen1_endLimit = c1 + AST_CHUNK_SIZE;
    state.arenaOffset = c1;
    stampChunkPages(c1, 1, ++state.chunkSequence);

    state.gen0_chunks = changetype<UnmanagedUint32Array>(atomicChunkAlloc(INITIAL_CHUNK_DIR_CAP * 4));
    state.gen0_chunk_cap = INITIAL_CHUNK_DIR_CAP;
    state.gen0_chunk_count = 1;
    let c0 = allocAlignedAstChunk();
    state.gen0_chunks[0] = c0;
    state.gen0_offset = c0;
    state.gen0_endLimit = c0 + AST_CHUNK_SIZE;
    stampChunkPages(c0, 0, ++state.chunkSequence);

    state.gen2_chunks = changetype<UnmanagedUint32Array>(atomicChunkAlloc(INITIAL_CHUNK_DIR_CAP * 4));
    state.gen2_chunk_cap = INITIAL_CHUNK_DIR_CAP;
    state.gen2_chunk_count = 1;
    let c2 = allocAlignedAstChunk();
    state.gen2_chunks[0] = c2;
    state.gen2_offset = c2;
    state.gen2_endLimit = c2 + AST_CHUNK_SIZE;
    stampChunkPages(c2, 2, ++state.chunkSequence);

    state.activeGeneration = 1;
    state.activeRootsCapacity = 1024;
    state.activeRootsPtr = changetype<UnmanagedUint32Array>(atomicChunkAlloc(state.activeRootsCapacity * 4));
    return state;
  }
  return changetype<SharedState>(global_shared_ptr);
}

export function allocAlignedAstChunk(): u32 {
  let s = S();
  if (s.freeChunkHead != 0) {
    let chunk = s.freeChunkHead;
    s.freeChunkHead = load<u32>(chunk as usize);
    if (s.freeChunkCount > 0) s.freeChunkCount--;
    memory.fill(chunk as usize, 0, AST_CHUNK_SIZE);
    return chunk;
  }
  let raw = atomicChunkAlloc(AST_CHUNK_SIZE * AST_SLAB_CHUNKS + 65536);
  let aligned = ((raw + 65535) & ~65535) as u32;
  for (let i: u32 = AST_SLAB_CHUNKS - 1; i >= 1; i--) {
    let extra = aligned + i * AST_CHUNK_SIZE;
    store<u32>(extra as usize, s.freeChunkHead);
    s.freeChunkHead = extra;
    s.freeChunkCount++;
  }
  memory.fill(aligned as usize, 0, AST_CHUNK_SIZE);
  return aligned;
}

export function stampChunkPages(chunkStart: u32, gen: u8, seq: u32): void {
  let s = S();
  let table = s.pageStampTable;
  if (changetype<usize>(table) == 0) return;
  let startPage = chunkStart >>> 16;
  let endPage = (chunkStart + AST_CHUNK_SIZE - 1) >>> 16;
  let val: u32 = ((gen as u32) << 24) | (seq & 0x00ffffff);
  for (let p = startPage; p <= endPage; p++) {
    if (p < PAGE_STAMP_CAPACITY) {
      table[p] = val;
    }
  }
}

export function clearChunkPages(chunkStart: u32): void {
  let s = S();
  let table = s.pageStampTable;
  if (changetype<usize>(table) == 0) return;
  let startPage = chunkStart >>> 16;
  let endPage = (chunkStart + AST_CHUNK_SIZE - 1) >>> 16;
  for (let p = startPage; p <= endPage; p++) {
    if (p < PAGE_STAMP_CAPACITY) {
      table[p] = 0;
    }
  }
}

export function arena_alloc(size: u32): u32 {
  return atomicChunkAlloc(size);
}

export function arena_free(ptr: u32): void {
  atomicChunkFree(ptr as usize);
}

export function arena_freeSnapshot(snapshotPtr: u32): void {
  atomicChunkFree(snapshotPtr as usize);
}

@unmanaged
export class ArenaSnapshot {
  activeGeneration: u8;
  gen0_offset: u32;
  gen0_currentChunk: u32;
  gen0_endLimit: u32;
  gen1_offset: u32;
  gen1_currentChunk: u32;
  gen1_endLimit: u32;
  gen2_offset: u32;
  gen2_currentChunk: u32;
  gen2_endLimit: u32;
}

export function arena_createSnapshot(): u32 {
  let s = S();
  let ptr = atomicChunkAlloc(offsetof<ArenaSnapshot>());
  let snap = changetype<ArenaSnapshot>(ptr);
  snap.activeGeneration = s.activeGeneration;
  snap.gen0_offset = s.gen0_offset;
  snap.gen0_currentChunk = s.gen0_active_chunk;
  snap.gen0_endLimit = s.gen0_endLimit;
  snap.gen1_offset = s.gen1_offset;
  snap.gen1_currentChunk = s.gen1_active_chunk;
  snap.gen1_endLimit = s.gen1_endLimit;
  snap.gen2_offset = s.gen2_offset;
  snap.gen2_currentChunk = s.gen2_active_chunk;
  snap.gen2_endLimit = s.gen2_endLimit;
  return ptr as u32;
}

export function arena_restoreSnapshot(snapshotPtr: u32): void {
  if (snapshotPtr == 0) return;
  let snap = changetype<ArenaSnapshot>(snapshotPtr);
  let s = S();
  s.activeGeneration = snap.activeGeneration;
  s.gen0_offset = snap.gen0_offset;
  s.gen0_active_chunk = snap.gen0_currentChunk;
  s.gen0_endLimit = snap.gen0_endLimit;
  s.gen1_offset = snap.gen1_offset;
  s.gen1_active_chunk = snap.gen1_currentChunk;
  s.gen1_endLimit = snap.gen1_endLimit;
  s.arenaOffset = snap.gen1_offset;
  s.gen2_offset = snap.gen2_offset;
  s.gen2_active_chunk = snap.gen2_currentChunk;
  s.gen2_endLimit = snap.gen2_endLimit;

  let offsetVal =
    snap.activeGeneration == 0
      ? snap.gen0_offset
      : snap.activeGeneration == 1
        ? snap.gen1_offset
        : snap.gen2_offset;
  s.atomicStoreOffset(offsetVal);
}

export function setActiveGeneration(gen: u8): void {
  S().activeGeneration = gen;
}

export function ensureInputBuffer(size: u32): usize {
  let required = size + 64;
  if (required > S().currentInputBufferSize) {
    let oldCap = S().currentInputBufferSize;
    let oldBuf = S().arenaBuffer;
    let newCap = oldCap;
    if (newCap == 0) newCap = 4 * 1024 * 1024;
    while (newCap < required) newCap *= 2;

    let newBuf = atomicChunkAlloc(newCap);
    if (oldBuf != 0 && oldCap > 64) {
      memory.copy((newBuf + 64) as usize, (oldBuf + 64) as usize, (oldCap - 64) as usize);
      atomicChunkFree(oldBuf as usize);
    }
    S().currentInputBufferSize = newCap;
    S().arenaBuffer = newBuf;
  }
  return S().arenaBuffer + 64;
}

export function getInputBuffer(): usize {
  return S().arenaBuffer + 64;
}

export function getNodeArenaStart(): u32 {
  return S().gen1_chunk_count > 0 ? S().gen1_chunks[0] : 0;
}

let fatPaddingCapacity: u32 = 100000;

export function ensureFatPaddingArena(): void {
  if (changetype<u32>(S().fatPaddingArenaPtr) == 0) {
    S().fatPaddingArenaPtr = changetype<UnmanagedUint32Array>(atomicChunkAlloc(fatPaddingCapacity * 4));
  }
}

export function getFatPaddingPtr(idx: u32): usize {
  return changetype<usize>(S().fatPaddingArenaPtr) + (idx << 2);
}

let currentDocFileId: u32 = 0;

export function ensureDocMaps(s: SharedState): void {
  if (changetype<usize>(s.docActiveChunk) == 0) {
    s.docActiveChunk = changetype<UnmanagedMap64>(UnmanagedMap64.create());
    s.docActiveOffset = changetype<UnmanagedMap64>(UnmanagedMap64.create());
    s.docChunkHead = changetype<UnmanagedMap64>(UnmanagedMap64.create());
  }
}

export function setAllocDocument(fileId: u32): void {
  currentDocFileId = fileId;
}

export function getAllocDocument(): u32 {
  return currentDocFileId;
}

export function appendGenChunk(s: SharedState, gen: u8, newChunk: u32): void {
  if (gen == 0) {
    if (s.gen0_chunk_count >= s.gen0_chunk_cap) {
      let oldCap = s.gen0_chunk_cap == 0 ? INITIAL_CHUNK_DIR_CAP : s.gen0_chunk_cap;
      let newCap = oldCap * 2;
      let oldPtr = changetype<usize>(s.gen0_chunks);
      let newPtr = atomicChunkAlloc(newCap * 4);
      if (oldPtr != 0) {
        memory.copy(newPtr, oldPtr, s.gen0_chunk_count * 4);
        atomicChunkFree(oldPtr);
      }
      s.gen0_chunks = changetype<UnmanagedUint32Array>(newPtr);
      s.gen0_chunk_cap = newCap;
    }
    s.gen0_chunks[s.gen0_chunk_count] = newChunk;
    s.gen0_chunk_count++;
  } else if (gen == 2) {
    if (s.gen2_chunk_count >= s.gen2_chunk_cap) {
      let oldCap = s.gen2_chunk_cap == 0 ? INITIAL_CHUNK_DIR_CAP : s.gen2_chunk_cap;
      let newCap = oldCap * 2;
      let oldPtr = changetype<usize>(s.gen2_chunks);
      let newPtr = atomicChunkAlloc(newCap * 4);
      if (oldPtr != 0) {
        memory.copy(newPtr, oldPtr, s.gen2_chunk_count * 4);
        atomicChunkFree(oldPtr);
      }
      s.gen2_chunks = changetype<UnmanagedUint32Array>(newPtr);
      s.gen2_chunk_cap = newCap;
    }
    s.gen2_chunks[s.gen2_chunk_count] = newChunk;
    s.gen2_chunk_count++;
  } else {
    if (s.gen1_chunk_count >= s.gen1_chunk_cap) {
      let oldCap = s.gen1_chunk_cap == 0 ? INITIAL_CHUNK_DIR_CAP : s.gen1_chunk_cap;
      let newCap = oldCap * 2;
      let oldPtr = changetype<usize>(s.gen1_chunks);
      let newPtr = atomicChunkAlloc(newCap * 4);
      if (oldPtr != 0) {
        memory.copy(newPtr, oldPtr, s.gen1_chunk_count * 4);
        atomicChunkFree(oldPtr);
      }
      s.gen1_chunks = changetype<UnmanagedUint32Array>(newPtr);
      s.gen1_chunk_cap = newCap;
    }
    s.gen1_chunks[s.gen1_chunk_count] = newChunk;
    s.gen1_chunk_count++;
  }
}

export function getArenaOffset(): u32 {
  return S().gen1_offset;
}

export function getArenaEnd(): u32 {
  return S().gen1_endLimit;
}

// --- Sub-arenas (String, Tensor, Scope) ---

export let stringArenaPtr: usize = 0;
export let stringArenaOffset: u32 = 0;
export let stringArenaCapacity: u32 = 64 * 1024;

export function ensureStringArena(bytesNeeded: u32 = 4096): void {
  if (stringArenaPtr == 0) {
    stringArenaPtr = atomicChunkAlloc(stringArenaCapacity);
    stringArenaOffset = 4;
  }
  if (stringArenaOffset + bytesNeeded > stringArenaCapacity) {
    let oldPtr = stringArenaPtr;
    let newCapacity = stringArenaCapacity * 2;
    while (stringArenaOffset + bytesNeeded > newCapacity) newCapacity *= 2;
    let newPtr = atomicChunkAlloc(newCapacity);
    memory.copy(newPtr, oldPtr, stringArenaOffset);
    atomicChunkFree(oldPtr);
    stringArenaPtr = newPtr;
    stringArenaCapacity = newCapacity;
  }
}

export function allocStringArenaSlot(byteSize: u32): u32 {
  ensureStringArena(byteSize);
  let handle = stringArenaOffset;
  stringArenaOffset += byteSize;
  return handle;
}

export let tensorArenaPtr: usize = 0;
export let tensorArenaOffset: u32 = 16;
export let tensorArenaCapacity: u32 = 1024 * 1024;

export function ensureTensorArena(bytesNeeded: u32): void {
  if (tensorArenaPtr == 0) {
    tensorArenaPtr = atomicChunkAlloc(tensorArenaCapacity);
  }
  if (tensorArenaOffset + bytesNeeded > tensorArenaCapacity) {
    let oldPtr = tensorArenaPtr;
    let newCapacity = tensorArenaCapacity * 2;
    while (tensorArenaOffset + bytesNeeded > newCapacity) {
      newCapacity *= 2;
    }
    let newPtr = atomicChunkAlloc(newCapacity);
    memory.copy(newPtr, oldPtr, tensorArenaOffset);
    atomicChunkFree(oldPtr);
    tensorArenaPtr = newPtr;
    tensorArenaCapacity = newCapacity;
  }
}

export function allocTensorArenaAligned(byteSize: u32): u32 {
  if (tensorArenaOffset == 0) tensorArenaOffset = 16;
  tensorArenaOffset = (tensorArenaOffset + 15) & ~15;
  let handle = tensorArenaOffset;
  ensureTensorArena(byteSize);
  tensorArenaOffset += byteSize;
  return handle;
}

export let scopeArenaPtr: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
export let scopeArenaOffset: u32 = 0;
export let scopeArenaCapacity: u32 = 1024 * 1024;

export function ensureScopeArena(bytesNeeded: u32): void {
  if (changetype<usize>(scopeArenaPtr) == 0) {
    scopeArenaPtr = changetype<UnmanagedUint32Array>(atomicChunkAlloc(scopeArenaCapacity));
  }
  if (scopeArenaOffset + bytesNeeded > scopeArenaCapacity) {
    let oldPtr = changetype<usize>(scopeArenaPtr);
    let newCapacity = scopeArenaCapacity * 2;
    while (scopeArenaOffset + bytesNeeded > newCapacity) newCapacity *= 2;
    let newPtr = atomicChunkAlloc(newCapacity);
    memory.copy(newPtr as usize, oldPtr, scopeArenaOffset);
    atomicChunkFree(oldPtr);
    scopeArenaPtr = changetype<UnmanagedUint32Array>(newPtr);
    scopeArenaCapacity = newCapacity;
  }
}

export function allocScopeArenaBlock(byteSize: u32): u32 {
  ensureScopeArena(byteSize);
  let off = scopeArenaOffset;
  scopeArenaOffset += byteSize;
  return off;
}

export function resetSubArenas(): void {
  if (stringArenaPtr != 0) stringArenaOffset = 4;
  if (tensorArenaPtr != 0) tensorArenaOffset = 16;
  if (changetype<usize>(scopeArenaPtr) != 0) scopeArenaOffset = 0;
}

export function arena_getMemoryUsage(): u32 {
  let total: u32 = 0;
  let s = S();
  total += s.gen0_chunk_count * AST_CHUNK_SIZE;
  total += s.gen1_chunk_count * AST_CHUNK_SIZE;
  total += s.gen2_chunk_count * AST_CHUNK_SIZE;
  total += s.activeDocChunkCount * AST_CHUNK_SIZE;
  total += s.currentInputBufferSize;
  total += stringArenaCapacity;
  return total;
}

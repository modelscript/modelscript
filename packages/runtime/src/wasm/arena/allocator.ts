// SPDX-License-Identifier: AGPL-3.0-or-later

import { UnmanagedUint32Array } from "../core/array";
import { getNodeFirstChild, getNodeNextSibling } from "./arena_accessors";
import {
  ASTNode,
  atomicChunkAlloc,
  atomicChunkFree,
  FLAG_GC_MARK,
  FLAG_HAS_ERROR,
  FLAG_IS_LEAF,
  FLAG_IS_TAINED,
  isLeafNode,
  LEAF_NODE_SIZE,
  LeafNode,
  NODE_SIZE,
} from "./node_types";
import {
  allocAlignedAstChunk,
  appendGenChunk,
  AST_CHUNK_SIZE,
  clearChunkPages,
  ensureDocMaps,
  getAllocDocument,
  INITIAL_CHUNK_DIR_CAP,
  resetSubArenas,
  S,
  SharedState,
  stampChunkPages,
} from "./shared_state";
import {
  clearSideTablesForRange,
  hasAnySideTableEntries,
  replayUndoLog,
  resetSideTables,
} from "./side_tables";

let gen0OversizedHead: usize = 0;
let gen2OversizedHead: usize = 0;

function freeOversizedList(gen: u8): void {
  let curr = gen == 2 ? gen2OversizedHead : gen0OversizedHead;
  if (gen == 2) gen2OversizedHead = 0;
  else gen0OversizedHead = 0;
  while (curr != 0) {
    let next = load<usize>(curr);
    atomicChunkFree(curr);
    curr = next;
  }
}

export function resetGeneration(gen: u8): void {
  if (gen == 1) {
    S().freeNodeHead = 0;
    S().fatPaddingCount = 0;
    if (S().activeDocChunkCount == 0) {
      resetSideTables();
      resetSubArenas();
    }
    if (S().gen1_chunk_count > 0) {
      let maxChunk1 = S().gen1_active_chunk < S().gen1_chunk_count ? S().gen1_active_chunk : S().gen1_chunk_count - 1;
      for (let i: u32 = 0; i <= maxChunk1; i++) {
        let chunkStart = S().gen1_chunks[i];
        let fillBytes: u32 =
          i == S().gen1_active_chunk
            ? S().gen1_offset >= chunkStart
              ? S().gen1_offset - chunkStart
              : 0
            : AST_CHUNK_SIZE;
        if (fillBytes > 0 && fillBytes <= AST_CHUNK_SIZE) memory.fill(chunkStart as usize, 0, fillBytes as usize);
      }
      S().gen1_active_chunk = 0;
      S().gen1_offset = S().gen1_chunks[0];
      S().arenaOffset = S().gen1_offset;
      S().gen1_endLimit = S().gen1_offset + AST_CHUNK_SIZE;
      stampChunkPages(S().gen1_chunks[0], 1, ++S().chunkSequence);
    }
  } else if (gen == 0) {
    freeOversizedList(0);
    if (S().gen0_chunk_count > 0) {
      let maxChunk0 = S().gen0_active_chunk < S().gen0_chunk_count ? S().gen0_active_chunk : S().gen0_chunk_count - 1;
      for (let i: u32 = 0; i <= maxChunk0; i++) {
        let chunkStart = S().gen0_chunks[i];
        let fillBytes: u32 =
          i == S().gen0_active_chunk
            ? S().gen0_offset >= chunkStart
              ? S().gen0_offset - chunkStart
              : 0
            : AST_CHUNK_SIZE;
        if (fillBytes > 0 && fillBytes <= AST_CHUNK_SIZE) memory.fill(chunkStart as usize, 0, fillBytes as usize);
      }
      S().gen0_active_chunk = 0;
      S().gen0_offset = S().gen0_chunks[0];
      S().gen0_endLimit = S().gen0_offset + AST_CHUNK_SIZE;
      stampChunkPages(S().gen0_chunks[0], 0, ++S().chunkSequence);
    }
  } else if (gen == 2) {
    replayUndoLog();
    freeOversizedList(2);
    if (S().gen2_chunk_count > 0) {
      let maxChunk2 = S().gen2_active_chunk < S().gen2_chunk_count ? S().gen2_active_chunk : S().gen2_chunk_count - 1;
      for (let i: u32 = 0; i <= maxChunk2; i++) {
        let chunkStart = S().gen2_chunks[i];
        let fillBytes: u32 =
          i == S().gen2_active_chunk
            ? S().gen2_offset >= chunkStart
              ? S().gen2_offset - chunkStart
              : 0
            : AST_CHUNK_SIZE;
        if (fillBytes > 0 && fillBytes <= AST_CHUNK_SIZE) memory.fill(chunkStart as usize, 0, fillBytes as usize);
      }
      S().gen2_active_chunk = 0;
      S().gen2_offset = S().gen2_chunks[0];
      S().gen2_endLimit = S().gen2_offset + AST_CHUNK_SIZE;
      stampChunkPages(S().gen2_chunks[0], 2, ++S().chunkSequence);
    }
  }
}

export function initArena(sizeBytes: u32): void {
  let s = S();
  if (changetype<usize>(s.gen1_chunks) == 0) {
    s.gen1_chunks = changetype<UnmanagedUint32Array>(atomicChunkAlloc(INITIAL_CHUNK_DIR_CAP * 4));
    s.gen1_chunk_cap = INITIAL_CHUNK_DIR_CAP;
  }
  if (changetype<usize>(s.gen0_chunks) == 0) {
    s.gen0_chunks = changetype<UnmanagedUint32Array>(atomicChunkAlloc(INITIAL_CHUNK_DIR_CAP * 4));
    s.gen0_chunk_cap = INITIAL_CHUNK_DIR_CAP;
  }
  if (changetype<usize>(s.gen2_chunks) == 0) {
    s.gen2_chunks = changetype<UnmanagedUint32Array>(atomicChunkAlloc(INITIAL_CHUNK_DIR_CAP * 4));
    s.gen2_chunk_cap = INITIAL_CHUNK_DIR_CAP;
  }

  let chunk1 = s.gen1_chunks[0];
  if (chunk1 == 0) {
    chunk1 = allocAlignedAstChunk();
    s.gen1_chunks[0] = chunk1;
  }
  stampChunkPages(chunk1, 1, ++s.chunkSequence);
  s.gen1_chunk_count = 1;
  s.gen1_active_chunk = 0;
  s.gen1_offset = chunk1;
  s.gen1_endLimit = chunk1 + AST_CHUNK_SIZE;

  let chunk0 = s.gen0_chunks[0];
  if (chunk0 == 0) {
    chunk0 = allocAlignedAstChunk();
    s.gen0_chunks[0] = chunk0;
  }
  stampChunkPages(chunk0, 0, ++s.chunkSequence);
  s.gen0_chunk_count = 1;
  s.gen0_active_chunk = 0;
  s.gen0_offset = chunk0;
  s.gen0_endLimit = chunk0 + AST_CHUNK_SIZE;

  let chunk2 = s.gen2_chunks[0];
  if (chunk2 == 0) {
    chunk2 = allocAlignedAstChunk();
    s.gen2_chunks[0] = chunk2;
  }
  stampChunkPages(chunk2, 2, ++s.chunkSequence);
  s.gen2_chunk_count = 1;
  s.gen2_active_chunk = 0;
  s.gen2_offset = chunk2;
  s.gen2_endLimit = chunk2 + AST_CHUNK_SIZE;

  s.activeGeneration = 1;
  s.arenaOffset = s.gen1_offset;
}

export function evictDocumentArena(fileId: u32): void {
  if (fileId == 0) return;
  let s = S();
  s.acquireLock();
  if (changetype<usize>(s.docChunkHead) == 0) {
    s.releaseLock();
    return;
  }
  let chunk = s.docChunkHead.get(fileId as u64);
  let activeChunk = s.docActiveChunk.get(fileId as u64);
  let activeOffset = s.docActiveOffset.get(fileId as u64);
  let hasAnySideTable = hasAnySideTableEntries();
  while (chunk != 0) {
    let next = load<u32>(chunk as usize);
    if (hasAnySideTable) {
      let endOff = chunk == activeChunk ? activeOffset : chunk + AST_CHUNK_SIZE;
      clearSideTablesForRange(chunk + 32, endOff);
    }
    clearChunkPages(chunk);
    store<u32>(chunk as usize, s.freeChunkHead);
    s.freeChunkHead = chunk;
    s.freeChunkCount++;
    if (s.activeDocChunkCount > 0) s.activeDocChunkCount--;
    chunk = next;
  }
  s.docChunkHead.delete(fileId as u64);
  s.docActiveChunk.delete(fileId as u64);
  s.docActiveOffset.delete(fileId as u64);
  if (s.activeDocChunkCount == 0 && s.activeRootCount == 0) {
    resetSubArenas();
  }
  s.releaseLock();
}

export function getDocumentChunkCount(fileId: u32): u32 {
  if (fileId == 0) return 0;
  let s = S();
  if (changetype<usize>(s.docChunkHead) == 0) return 0;
  let count: u32 = 0;
  let chunk = s.docChunkHead.get(fileId as u64);
  while (chunk != 0) {
    count++;
    chunk = load<u32>(chunk as usize);
  }
  return count;
}

@inline
function claimNodeSlot(size: u32): u32 {
  let s = S();
  s.allocCount++;
  let ptr: u32 = 0;
  let docId = getAllocDocument();

  if (docId != 0) {
    s.acquireLock();
    ensureDocMaps(s);
    let chunk = s.docActiveChunk.get(docId as u64);
    let offset = s.docActiveOffset.get(docId as u64);
    if (chunk == 0 || offset + size > chunk + AST_CHUNK_SIZE) {
      if (chunk != 0 && offset < chunk + AST_CHUNK_SIZE) {
        store<u32>(offset as usize, 0);
      }
      let newChunk = allocAlignedAstChunk();
      s.activeDocChunkCount++;
      stampChunkPages(newChunk, 1, ++s.chunkSequence);
      let headChunk = s.docChunkHead.get(docId as u64);
      store<u32>(newChunk as usize, headChunk);
      store<u32>((newChunk + 4) as usize, docId);
      s.docChunkHead.set(docId as u64, newChunk);

      chunk = newChunk;
      offset = chunk + 32;
      s.docActiveChunk.set(docId as u64, chunk);
    }
    ptr = offset;
    s.docActiveOffset.set(docId as u64, offset + size);
    s.releaseLock();
  } else {
    let endLimit =
      s.activeGeneration == 0 ? s.gen0_endLimit : s.activeGeneration == 1 ? s.gen1_endLimit : s.gen2_endLimit;

    ptr = s.atomicAddOffset(size);

    if (ptr + size > endLimit) {
      let isGen0 = s.activeGeneration == 0;
      let isGen2 = s.activeGeneration == 2;
      s.acquireLock();

      let currentPtrLoc = s.atomicLoadOffset();
      let currentEndLimit = isGen0 ? s.gen0_endLimit : isGen2 ? s.gen2_endLimit : s.gen1_endLimit;

      if (currentPtrLoc + size > currentEndLimit) {
        if (ptr < endLimit) {
          store<u32>(ptr as usize, 0);
        }
        let activeChunk = isGen0 ? s.gen0_active_chunk : isGen2 ? s.gen2_active_chunk : s.gen1_active_chunk;
        let chunkCount = isGen0 ? s.gen0_chunk_count : isGen2 ? s.gen2_chunk_count : s.gen1_chunk_count;

        let newChunk: u32 = 0;
        let usingRecycled = false;

        let chunkArray = isGen0 ? s.gen0_chunks : isGen2 ? s.gen2_chunks : s.gen1_chunks;
        if (activeChunk + 1 < chunkCount) {
          newChunk = chunkArray[activeChunk + 1];
          usingRecycled = true;
        } else {
          newChunk = allocAlignedAstChunk();
        }

        let gen: u8 = isGen0 ? 0 : isGen2 ? 2 : 1;
        stampChunkPages(newChunk, gen, ++s.chunkSequence);

        if (isGen0) {
          s.gen0_active_chunk++;
          if (!usingRecycled) appendGenChunk(s, 0, newChunk);
          s.gen0_endLimit = newChunk + AST_CHUNK_SIZE;
        } else if (isGen2) {
          s.gen2_active_chunk++;
          if (!usingRecycled) appendGenChunk(s, 2, newChunk);
          s.gen2_endLimit = newChunk + AST_CHUNK_SIZE;
        } else {
          s.gen1_active_chunk++;
          if (!usingRecycled) appendGenChunk(s, 1, newChunk);
          s.gen1_endLimit = newChunk + AST_CHUNK_SIZE;
        }
        s.atomicStoreOffset(newChunk + size);
        ptr = newChunk;
      } else {
        ptr = s.atomicAddOffset(size);
      }

      s.releaseLock();
    }

    if (s.activeGeneration == 1) {
      s.arenaOffset = ptr + size;
    }
  }
  return ptr;
}

export function allocNode(
  type: u16,
  paddingLength: u32,
  byteLength: u32,
  envHash: u32,
  isTainted: boolean = false,
  startState: u32 = 0,
): u32 {
  let ptr = claimNodeSlot(NODE_SIZE);

  let initialFlags: u16 = 0;
  if (type == 0) {
    initialFlags |= FLAG_HAS_ERROR;
  }
  if (isTainted) {
    initialFlags |= FLAG_IS_TAINED;
  }

  let node = changetype<ASTNode>(ptr);
  node.word0 = ((type as u32) & 0xffff) | ((initialFlags as u32) << 16);
  node.byteLength = byteLength;
  node.paddingLength = paddingLength;
  node.firstChild = 0;
  node.nextSibling = 0;
  node.word5 = (startState & 0xffff) | ((envHash & 0xff) << 16);
  node.merkleLow = 0;
  node.merkleHigh = 0;

  return ptr;
}

export function allocLeafNode(
  type: u16,
  paddingLength: u32,
  byteLength: u32,
  envHash: u32,
  isTainted: boolean = false,
  startState: u32 = 0,
): u32 {
  if (type == 0 || paddingLength > 4095 || byteLength > 4095) {
    return allocNode(type, paddingLength, byteLength, envHash, isTainted, startState);
  }
  let ptr = claimNodeSlot(LEAF_NODE_SIZE);
  let initialFlags: u16 = FLAG_IS_LEAF;
  if (isTainted) {
    initialFlags |= FLAG_IS_TAINED;
  }
  let leaf = changetype<LeafNode>(ptr);
  leaf.word0 = ((type as u32) & 0xffff) | ((initialFlags as u32) << 16);
  leaf.packedMeta = (byteLength & 0xfff) | ((paddingLength & 0xfff) << 12) | ((envHash & 0xff) << 24);
  leaf.nextSibling = 0;
  leaf.merkleLow = 0;
  return ptr;
}

export function allocAstNode(type: u16, paddingLength: u32, byteLength: u32, envHash: u32): u32 {
  return allocNode(type, paddingLength, byteLength, envHash, false, 0);
}

export function arena_allocNode(type: u16): u32 {
  return allocNode(type, 0, 0, 0);
}

export function allocGen0(sizeBytes: u32): u32 {
  let rem = sizeBytes % 4;
  if (rem != 0) sizeBytes += 4 - rem;

  let isGen2 = S().activeGeneration == 2;

  if (sizeBytes > AST_CHUNK_SIZE) {
    let raw = atomicChunkAlloc(sizeBytes + 16) as usize;
    if (isGen2) {
      store<usize>(raw, gen2OversizedHead);
      gen2OversizedHead = raw;
    } else {
      store<usize>(raw, gen0OversizedHead);
      gen0OversizedHead = raw;
    }
    return (raw + 16) as u32;
  }

  let ptrLoc: usize =
    changetype<usize>(S()) + (isGen2 ? offsetof<SharedState>("gen2_offset") : offsetof<SharedState>("gen0_offset"));

  let ptr: u32 = atomic.add<u32>(ptrLoc, sizeBytes);

  let endLimit = isGen2 ? S().gen2_endLimit : S().gen0_endLimit;

  if (ptr + sizeBytes > endLimit) {
    let lockLoc = changetype<usize>(S()) + offsetof<SharedState>("allocLock");

    while (atomic.cmpxchg<u32>(lockLoc, 0, 1) != 0) {
      /* spin */
    }

    let currentPtrLoc: u32 = atomic.load<u32>(ptrLoc);
    let currentEndLimit = isGen2 ? S().gen2_endLimit : S().gen0_endLimit;

    if (currentPtrLoc + sizeBytes > currentEndLimit) {
      let activeChunk = isGen2 ? S().gen2_active_chunk : S().gen0_active_chunk;
      let chunkCount = isGen2 ? S().gen2_chunk_count : S().gen0_chunk_count;

      let newChunk: u32 = 0;
      let usingRecycled = false;

      let chunkArray = isGen2 ? S().gen2_chunks : S().gen0_chunks;
      if (activeChunk + 1 < chunkCount) {
        newChunk = chunkArray[activeChunk + 1];
        usingRecycled = true;
      } else {
        newChunk = atomicChunkAlloc(AST_CHUNK_SIZE);
      }

      if (isGen2) {
        S().gen2_active_chunk++;
        if (!usingRecycled) appendGenChunk(S(), 2, newChunk);
        S().gen2_endLimit = newChunk + AST_CHUNK_SIZE;
      } else {
        S().gen0_active_chunk++;
        if (!usingRecycled) appendGenChunk(S(), 0, newChunk);
        S().gen0_endLimit = newChunk + AST_CHUNK_SIZE;
      }
      atomic.store<u32>(ptrLoc, newChunk + sizeBytes);
      ptr = newChunk;
    } else {
      ptr = atomic.add<u32>(ptrLoc, sizeBytes);
    }

    atomic.store<u32>(lockLoc, 0);
  }

  return ptr;
}

let saved_gen_offset: u32 = 0;
let saved_freeNodeHead: u32 = 0;
let saved_gen_active_chunk: u32 = 0;
let saved_gen_endLimit: u32 = 0;

let saved_gen2_offset: u32 = 0;
let saved_gen2_active_chunk: u32 = 0;
let saved_gen2_endLimit: u32 = 0;

let saved_fatPaddingCount: u32 = 0;

export function checkpointMemory(): void {
  if (S().activeGeneration == 0) {
    saved_gen_offset = S().gen0_offset;
    saved_gen_active_chunk = S().gen0_active_chunk;
    saved_gen_endLimit = S().gen0_endLimit;
  } else if (S().activeGeneration == 2) {
    saved_gen2_offset = S().gen2_offset;
    saved_gen2_active_chunk = S().gen2_active_chunk;
    saved_gen2_endLimit = S().gen2_endLimit;
  } else {
    saved_gen_offset = S().gen1_offset;
    saved_gen_active_chunk = S().gen1_active_chunk;
    saved_gen_endLimit = S().gen1_endLimit;
  }
  saved_freeNodeHead = S().freeNodeHead;
  saved_fatPaddingCount = S().fatPaddingCount;
}

export function rollbackMemory(): void {
  if (S().activeGeneration == 0) {
    S().gen0_offset = saved_gen_offset;
    S().gen0_active_chunk = saved_gen_active_chunk;
    S().gen0_endLimit = saved_gen_endLimit;
  } else if (S().activeGeneration == 2) {
    S().gen2_offset = saved_gen2_offset;
    S().gen2_active_chunk = saved_gen2_active_chunk;
    S().gen2_endLimit = saved_gen2_endLimit;
  } else {
    S().gen1_offset = saved_gen_offset;
    S().gen1_active_chunk = saved_gen_active_chunk;
    S().gen1_endLimit = saved_gen_endLimit;
    S().arenaOffset = saved_gen_offset;
  }
  S().freeNodeHead = saved_freeNodeHead;
  S().fatPaddingCount = saved_fatPaddingCount;
}

export function registerRoot(rootPtr: u32): void {
  if (rootPtr == 0) return;
  for (let i: u32 = 0; i < S().activeRootCount; i++) {
    if (S().activeRootsPtr[i] == rootPtr) return;
  }

  if (S().activeRootCount >= S().activeRootsCapacity) {
    let oldPtr = changetype<usize>(S().activeRootsPtr);
    let oldCap = S().activeRootsCapacity;
    let newCap = oldCap == 0 ? 1024 : oldCap * 2;
    let newPtr = atomicChunkAlloc(newCap * 4);
    if (oldCap > 0 && oldPtr != 0) {
      memory.copy(newPtr, oldPtr, oldCap * 4);
      atomicChunkFree(oldPtr);
    }
    S().activeRootsPtr = changetype<UnmanagedUint32Array>(newPtr);
    S().activeRootsCapacity = newCap;
  }
  S().activeRootsPtr[S().activeRootCount++] = rootPtr;
}

export function dropRoot(rootPtr: u32): void {
  for (let i: u32 = 0; i < S().activeRootCount; i++) {
    if (S().activeRootsPtr[i] == rootPtr) {
      S().activeRootsPtr[i] = S().activeRootsPtr[S().activeRootCount - 1];
      S().activeRootCount--;
      return;
    }
  }
}

const GC_STACK_CAPACITY: u32 = 4096;

function ensureGcStack(): void {
  if (changetype<usize>(S().gcStackPtr) == 0) {
    S().gcStackCapacity = GC_STACK_CAPACITY;
    S().gcStackPtr = changetype<UnmanagedUint32Array>(heap.alloc(S().gcStackCapacity * 4));
  }
}

@inline
function pushGcStack(val: u32, stackTop: u32): u32 {
  if (stackTop >= S().gcStackCapacity) {
    let oldPtr = changetype<usize>(S().gcStackPtr);
    let newCap = S().gcStackCapacity * 2;
    let newPtr = heap.alloc(newCap * 4);
    memory.copy(newPtr, oldPtr, S().gcStackCapacity * 4);
    if (oldPtr != 0) heap.free(oldPtr);
    S().gcStackPtr = changetype<UnmanagedUint32Array>(newPtr);
    S().gcStackCapacity = newCap;
  }
  S().gcStackPtr[stackTop] = val;
  return stackTop + 1;
}

export function clearAstMarks(rootToKeep: u32): void {
  ensureGcStack();

  let stackTop: u32 = 0;
  let gcHighWaterMark: u32 = 0;

  if (rootToKeep != 0) {
    stackTop = pushGcStack(rootToKeep, stackTop);
  }

  for (let i: u32 = 0; i < S().activeRootCount; i++) {
    stackTop = pushGcStack(S().activeRootsPtr[i], stackTop);
  }

  while (stackTop > 0) {
    stackTop--;
    let curr = S().gcStackPtr[stackTop];
    if (curr == 0) continue;

    let currNode = changetype<ASTNode>(curr);

    if (!currNode.isGcMarked) {
      currNode.isGcMarked = true;

      if (curr > gcHighWaterMark) gcHighWaterMark = curr;

      let child = getNodeFirstChild(curr);
      while (child != 0) {
        stackTop = pushGcStack(child, stackTop);
        child = getNodeNextSibling(child);
      }
    }
  }

  let s = S();
  s.freeNodeHead = 0;
  if (s.gen1_chunk_count == 0) return;

  let activeChunk = s.gen1_active_chunk;
  if (activeChunk >= s.gen1_chunk_count) {
    activeChunk = s.gen1_chunk_count - 1;
  }

  let writeChunk: u32 = 0;
  for (let i: u32 = 0; i <= activeChunk; i++) {
    let start = s.gen1_chunks[i];
    let sweepEnd = i == activeChunk ? s.gen1_offset : start + AST_CHUNK_SIZE;
    let lastLivePtr: u32 = start;
    let hasLive = false;

    let ptr = start;
    while (ptr < sweepEnd) {
      let step = isLeafNode(ptr) ? LEAF_NODE_SIZE : NODE_SIZE;
      let node = changetype<ASTNode>(ptr);
      if (node.isGcMarked) {
        hasLive = true;
        lastLivePtr = ptr + step;
        node.clearFlag((FLAG_GC_MARK | 8 /* FLAG_LSP_VISITED */) as u16);
      }
      ptr += step;
    }

    if (i == activeChunk) {
      if (writeChunk != i) {
        let tmp = s.gen1_chunks[writeChunk];
        s.gen1_chunks[writeChunk] = start;
        s.gen1_chunks[i] = tmp;
      }
      s.gen1_active_chunk = writeChunk;
      s.gen1_offset = lastLivePtr;
      s.gen1_endLimit = start + AST_CHUNK_SIZE;
    } else if (hasLive) {
      if (writeChunk != i) {
        let tmp = s.gen1_chunks[writeChunk];
        s.gen1_chunks[writeChunk] = start;
        s.gen1_chunks[i] = tmp;
      }
      writeChunk++;
    }
  }
}

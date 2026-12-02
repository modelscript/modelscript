// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  atomicChunkAlloc,
  ChunkedUint32Array,
  createChunkedUint32Array,
} from "../core/array";
import { PAGE_SIZE, BTreePage } from "./btree_page";
import { PagedBTreeStore } from "./paged_btree";

// ----------------------------------------------------------------------------
// Global Singleton & Exported WASM API
// ----------------------------------------------------------------------------

let g_pagedStore: PagedBTreeStore | null = null;
let g_pagedQueryBuf: ChunkedUint32Array | null = null;
let g_pagedQueryFlatPtr: usize = 0;
let g_pagedQueryFlatCap: u32 = 0;

function ensurePagedStore(): void {
  if (g_pagedStore == null) {
    let ptr = atomicChunkAlloc(offsetof<PagedBTreeStore>()) as usize;
    let store = changetype<PagedBTreeStore>(ptr);
    store.init(512); // Default 512 frames = 2 MB buffer pool
    g_pagedStore = store;
    g_pagedQueryBuf = createChunkedUint32Array(512);
  }
}

export function paged_init(bufferPoolFrames: u32 = 512): void {
  let ptr = atomicChunkAlloc(offsetof<PagedBTreeStore>()) as usize;
  let store = changetype<PagedBTreeStore>(ptr);
  store.init(bufferPoolFrames);
  g_pagedStore = store;
  g_pagedQueryBuf = createChunkedUint32Array(512);
}

export function paged_insertTriple(s: u32, p: u32, o: u32, axiomType: u32, flags: u32): u32 {
  ensurePagedStore();
  return g_pagedStore!.insert(s, p, o, axiomType as u16, flags as u16);
}

export function paged_deleteTriple(s: u32, p: u32, o: u32): u32 {
  ensurePagedStore();
  return g_pagedStore!.delete(s, p, o);
}

export function paged_findTriples(s: u32, p: u32, o: u32): u32 {
  ensurePagedStore();
  g_pagedQueryBuf!.clear();
  let count = g_pagedStore!.find(s, p, o, g_pagedQueryBuf!);

  let totalWords = count * 5; // 5 words per triple: s, p, o, type, flags
  if (totalWords > g_pagedQueryFlatCap) {
    g_pagedQueryFlatCap = totalWords + 256;
    g_pagedQueryFlatPtr = atomicChunkAlloc(g_pagedQueryFlatCap * sizeof<u32>()) as usize;
  }

  g_pagedQueryBuf!.copyToFlat(g_pagedQueryFlatPtr);
  return count;
}

export function paged_findTriplesCommitted(s: u32, p: u32, o: u32): u32 {
  ensurePagedStore();
  g_pagedQueryBuf!.clear();
  let count = g_pagedStore!.findCommitted(s, p, o, g_pagedQueryBuf!);

  let totalWords = count * 5;
  if (totalWords > g_pagedQueryFlatCap) {
    g_pagedQueryFlatCap = totalWords + 256;
    g_pagedQueryFlatPtr = atomicChunkAlloc(g_pagedQueryFlatCap * sizeof<u32>()) as usize;
  }

  g_pagedQueryBuf!.copyToFlat(g_pagedQueryFlatPtr);
  return count;
}

export function paged_findTriplesObjectRange(p: u32, minObj: u32, maxObj: u32): u32 {
  ensurePagedStore();
  g_pagedQueryBuf!.clear();
  let count = g_pagedStore!.findObjectRange(p, minObj, maxObj, g_pagedQueryBuf!);

  let totalWords = count * 5;
  if (totalWords > g_pagedQueryFlatCap) {
    g_pagedQueryFlatCap = totalWords + 256;
    g_pagedQueryFlatPtr = atomicChunkAlloc(g_pagedQueryFlatCap * sizeof<u32>()) as usize;
  }

  g_pagedQueryBuf!.copyToFlat(g_pagedQueryFlatPtr);
  return count;
}

export function paged_leapfrogJoinTriangle(p1: u32, p2: u32, p3: u32): u32 {
  ensurePagedStore();
  g_pagedQueryBuf!.clear();
  let count = g_pagedStore!.leapfrogJoinTriangle(p1, p2, p3, g_pagedQueryBuf!);

  let totalWords = count * 3; // 3 words per triangle match: x, y, z
  if (totalWords > g_pagedQueryFlatCap) {
    g_pagedQueryFlatCap = totalWords + 256;
    g_pagedQueryFlatPtr = atomicChunkAlloc(g_pagedQueryFlatCap * sizeof<u32>()) as usize;
  }

  g_pagedQueryBuf!.copyToFlat(g_pagedQueryFlatPtr);
  return count;
}

export function paged_getPrefixCompressedSize(): u32 {
  if (g_pagedStore == null) return 0;
  return g_pagedStore!.getPrefixCompressedSize();
}

export function paged_compressPageToExchange(pageId: u32): u32 {
  ensurePagedStore();
  let ptr = g_pagedStore!.bufferPool.fetchPage(pageId);
  if (ptr == 0) return 0;
  return BTreePage.compressPagePrefixRuns(ptr, g_pagedStore!.bufferPool.exchangeBuffer);
}

export function paged_decompressExchangeToPage(pageId: u32): u32 {
  ensurePagedStore();
  if (pageId == 0) return 0;
  let exPtr = g_pagedStore!.bufferPool.exchangeBuffer;
  if (exPtr == 0) return 0;
  let framePtr = g_pagedStore!.bufferPool.fetchPage(pageId);
  if (framePtr == 0) return 0;
  let count = BTreePage.decompressPagePrefixRuns(exPtr, framePtr);
  g_pagedStore!.bufferPool.overwritePage(pageId, framePtr);
  if (pageId >= g_pagedStore!.bufferPool.nextAllocPageId) {
    g_pagedStore!.bufferPool.nextAllocPageId = pageId + 1;
  }
  return count;
}

export function paged_beginTx(): u32 {
  ensurePagedStore();
  return g_pagedStore!.beginTransaction() as u32;
}

export function paged_commitTx(): u32 {
  if (g_pagedStore == null) return 0;
  return g_pagedStore!.commitTransaction();
}

export function paged_abortTx(): u32 {
  if (g_pagedStore == null) return 0;
  return g_pagedStore!.abortTransaction();
}

export function paged_getTxId(): u32 {
  if (g_pagedStore == null) return 1;
  return g_pagedStore!.currentTxId as u32;
}

export function paged_getCommittedTxId(): u32 {
  if (g_pagedStore == null) return 1;
  return g_pagedStore!.committedTxId as u32;
}

export function paged_getCowClonesCount(): u32 {
  if (g_pagedStore == null) return 0;
  return g_pagedStore!.cowClonesCount;
}

export function paged_getFreePageCount(): u32 {
  if (g_pagedStore == null) return 0;
  return g_pagedStore!.freePages.length;
}

export function paged_getFreePageAt(index: u32): u32 {
  if (g_pagedStore == null || index >= g_pagedStore!.freePages.length) return 0;
  return g_pagedStore!.freePages.get(index);
}

export function paged_pushFreePage(pageId: u32): void {
  ensurePagedStore();
  if (pageId > 0) {
    g_pagedStore!.freePages.push(pageId);
  }
}

export function paged_getSpoRoot(): u32 {
  if (g_pagedStore == null) return 0;
  return g_pagedStore!.spoRootPageId;
}

export function paged_getPosRoot(): u32 {
  if (g_pagedStore == null) return 0;
  return g_pagedStore!.posRootPageId;
}

export function paged_getOspRoot(): u32 {
  if (g_pagedStore == null) return 0;
  return g_pagedStore!.ospRootPageId;
}

export function paged_restoreSuperblock(
  txId: u32,
  spoRoot: u32,
  posRoot: u32,
  ospRoot: u32,
  totalTriples: u32,
  nextAllocPageId: u32,
): void {
  ensurePagedStore();
  let s = g_pagedStore!;
  s.currentTxId = txId as u64;
  s.committedTxId = txId as u64;
  s.spoRootPageId = spoRoot;
  s.posRootPageId = posRoot;
  s.ospRootPageId = ospRoot;
  s.rootPageId = spoRoot;
  s.committedSpoRoot = spoRoot;
  s.committedPosRoot = posRoot;
  s.committedOspRoot = ospRoot;
  s.totalTriples = totalTriples;
  s.committedTotalTriples = totalTriples;
  s.bufferPool.nextAllocPageId = nextAllocPageId;
  s.inTransaction = false;
  s.freePages.clear();
}

export function paged_getQueryBufferPtr(): usize {
  return g_pagedQueryFlatPtr;
}

export function paged_getExchangeBufferPtr(): usize {
  ensurePagedStore();
  return g_pagedStore!.bufferPool.exchangeBuffer;
}

export function paged_readPageToExchange(pageId: u32): u32 {
  ensurePagedStore();
  let ptr = g_pagedStore!.bufferPool.fetchPage(pageId);
  if (ptr == 0) return 0;
  memory.copy(g_pagedStore!.bufferPool.exchangeBuffer, ptr, PAGE_SIZE);
  return 1;
}

export function paged_writeExchangeToPage(pageId: u32): u32 {
  ensurePagedStore();
  if (pageId == 0) return 0;
  let exPtr = g_pagedStore!.bufferPool.exchangeBuffer;
  if (exPtr == 0) return 0;
  g_pagedStore!.bufferPool.overwritePage(pageId, exPtr);
  if (pageId >= g_pagedStore!.bufferPool.nextAllocPageId) {
    g_pagedStore!.bufferPool.nextAllocPageId = pageId + 1;
  }
  return 1;
}

export function paged_getPageLsn(pageId: u32): u32 {
  if (g_pagedStore == null || pageId == 0) return 0;
  let val = g_pagedStore!.bufferPool.getPageFrameVal(pageId);
  if (val > 0) {
    let fPtr = g_pagedStore!.bufferPool.getFramePointer(val - 1);
    if (fPtr != 0) return BTreePage.getLSN(fPtr) as u32;
  }
  let diskPtr = g_pagedStore!.bufferPool.getVirtualDiskPage(pageId);
  if (diskPtr != 0) {
    return BTreePage.getLSN(diskPtr) as u32;
  }
  let ptr = g_pagedStore!.bufferPool.fetchPage(pageId);
  if (ptr == 0) return 0;
  return BTreePage.getLSN(ptr) as u32;
}

export function paged_flush(): u32 {
  if (g_pagedStore == null) return 0;
  return g_pagedStore!.bufferPool.flushAll();
}

export function paged_getPageCount(): u32 {
  if (g_pagedStore == null) return 0;
  return g_pagedStore!.bufferPool.nextAllocPageId - 1;
}

export function paged_getTotalTriples(): u32 {
  if (g_pagedStore == null) return 0;
  return g_pagedStore!.totalTriples;
}

export function paged_getCommittedTotalTriples(): u32 {
  if (g_pagedStore == null) return 0;
  return g_pagedStore!.inTransaction
    ? g_pagedStore!.committedTotalTriples
    : g_pagedStore!.totalTriples;
}

export function paged_getBufferPoolHitRate(): f32 {
  if (g_pagedStore == null) return 1.0;
  return g_pagedStore!.bufferPool.getHitRate();
}


// SPDX-License-Identifier: AGPL-3.0-or-later
// General-purpose free-list allocator (`HeapAllocator implements Allocator`) backed by linear memory.
// Supports `allocate`, `free` (with double-free guard and backward+forward coalescing), and `reallocate`.
import { copyBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { alignUpPowerOfTwo } from "@modelscript/std/core/num";
import { Allocator } from "@modelscript/std/mem/allocator";

// Shared low-memory control slots (above arena.ms's 512..527, below the 1024-byte data segment).
const HEAP_DEFAULT_ADDR: usize = 528;
const HEAP_LOCK_ADDR: usize = 536;

function acquireHeapLock(): void {
  let lockPtr = HEAP_LOCK_ADDR as i32*;
  while (atomicCas<i32>(lockPtr, 0, 1, 0) != 0) {}
}

function releaseHeapLock(): void {
  atomicStore<i32>(HEAP_LOCK_ADDR as i32*, 0, 0);
}

// Every block starts with an 8-byte-aligned header (16 bytes on 32-bit, 32 bytes on 64-bit):
//   offset 0:                  payloadSize (usize)
//   offset sizeof(usize):      isFree (i32: 1 = free, 0 = allocated)
//   offset 2 * sizeof(usize):  nextBlock (usize: next block in address order, or 0)
//   offset 3 * sizeof(usize):  prevBlock (usize: previous block in address order, or 0)
function blockHeaderSize(): usize {
  return alignUpPowerOfTwo((sizeof(usize) as usize) * 4, 8);
}

function blockSize(hdr: usize): usize { return (hdr as usize*)[0]; }
function setBlockSize(hdr: usize, sz: usize): void { (hdr as usize*)[0] = sz; }
function blockIsFree(hdr: usize): bool { return ((hdr + (sizeof(usize) as usize)) as i32*)[0] != 0; }
function setBlockFree(hdr: usize, free: i32): void { ((hdr + (sizeof(usize) as usize)) as i32*)[0] = free; }
function blockNext(hdr: usize): usize { return ((hdr + (sizeof(usize) as usize) * 2) as usize*)[0]; }
function setBlockNext(hdr: usize, nxt: usize): void { ((hdr + (sizeof(usize) as usize) * 2) as usize*)[0] = nxt; }
function blockPrev(hdr: usize): usize { return ((hdr + (sizeof(usize) as usize) * 3) as usize*)[0]; }
function setBlockPrev(hdr: usize, prv: usize): void { ((hdr + (sizeof(usize) as usize) * 3) as usize*)[0] = prv; }

export class HeapAllocator implements Allocator {
  firstBlock: usize;
  lastBlock: usize;

  constructor() {
    this.firstBlock = 0;
    this.lastBlock = 0;
  }

  growHeap(minBytes: usize): usize {
    let hdrSize = blockHeaderSize();
    let total = minBytes + hdrSize;
    if (total < minBytes) return 0;
    let rounded = total + 65535;
    if (rounded < total) return 0;
    let pagesU = rounded >> 16;
    if (pagesU == 0 || pagesU > (65536 as usize)) return 0;
    let pages = pagesU as i32;
    if (pages < 1) return 0;
    let prev = memory.grow(pages);
    if (prev < 0) return 0;
    let hdr = (prev as usize) << 16;
    let chunkBytes = (pages as usize) << 16;
    if (chunkBytes <= hdrSize) return 0;
    let chunkSize = chunkBytes - hdrSize;
    setBlockSize(hdr, chunkSize);
    setBlockFree(hdr, 1);
    setBlockNext(hdr, 0);
    if (this.lastBlock == 0) {
      setBlockPrev(hdr, 0);
      this.firstBlock = hdr;
      this.lastBlock = hdr;
    } else {
      setBlockPrev(hdr, this.lastBlock);
      setBlockNext(this.lastBlock, hdr);
      this.lastBlock = hdr;
    }
    return hdr;
  }

  allocate(bytes: usize): usize {
    let hdrSize = blockHeaderSize();
    let req = bytes if bytes > 0 else 8;
    let want = alignUpPowerOfTwo(req, 8);
    if (want == 0 || want < req) return 0;
    let cur = this.firstBlock;
    while (cur != 0) {
      if (blockIsFree(cur) && blockSize(cur) >= want) {
        let avail = blockSize(cur);
        // Split block if remainder can hold a header + at least 16 bytes.
        if (avail - want >= hdrSize + 16) {
          let split = cur + hdrSize + want;
          let nxt = blockNext(cur);
          setBlockSize(split, avail - want - hdrSize);
          setBlockFree(split, 1);
          setBlockNext(split, nxt);
          setBlockPrev(split, cur);
          if (nxt != 0) setBlockPrev(nxt, split);
          setBlockSize(cur, want);
          setBlockNext(cur, split);
          if (this.lastBlock == cur) this.lastBlock = split;
        }
        setBlockFree(cur, 0);
        let payload = cur + hdrSize;
        zeroBytes(payload, want);
        return payload;
      }
      cur = blockNext(cur);
    }
    let grown = this.growHeap(want);
    if (grown == 0) return 0;
    return this.allocate(want);
  }

  free(ptr: usize): void {
    if (ptr == 0) return;
    let hdrSize = blockHeaderSize();
    let hdr = ptr - hdrSize;
    if (blockIsFree(hdr)) return;
    setBlockFree(hdr, 1);
    // Coalesce contiguous free blocks forward.
    let nxt = blockNext(hdr);
    while (nxt != 0 && blockIsFree(nxt) && hdr + hdrSize + blockSize(hdr) == nxt) {
      let after = blockNext(nxt);
      setBlockSize(hdr, blockSize(hdr) + hdrSize + blockSize(nxt));
      setBlockNext(hdr, after);
      if (after != 0) setBlockPrev(after, hdr);
      if (this.lastBlock == nxt) this.lastBlock = hdr;
      nxt = after;
    }
    // Coalesce contiguous free blocks backward.
    let prv = blockPrev(hdr);
    while (prv != 0 && blockIsFree(prv) && prv + hdrSize + blockSize(prv) == hdr) {
      let after = blockNext(hdr);
      setBlockSize(prv, blockSize(prv) + hdrSize + blockSize(hdr));
      setBlockNext(prv, after);
      if (after != 0) setBlockPrev(after, prv);
      if (this.lastBlock == hdr) this.lastBlock = prv;
      hdr = prv;
      prv = blockPrev(hdr);
    }
  }

  reallocate(ptr: usize, newBytes: usize): usize {
    if (ptr == 0) return this.allocate(newBytes);
    let hdr = ptr - blockHeaderSize();
    let oldSize = blockSize(hdr);
    let req = newBytes if newBytes > 0 else 8;
    let want = alignUpPowerOfTwo(req, 8);
    if (want == 0 || want < req) return 0;
    if (oldSize >= want) return ptr;
    let fresh = this.allocate(want);
    if (fresh == 0) return 0;
    copyBytes(fresh, ptr, oldSize);
    this.free(ptr);
    return fresh;
  }
}

// Static free-list allocator policy for `new<Heap> T(...)`.
// Synchronized via a low-memory spinlock so all threads share one HeapAllocator under `--shared-memory`.
export class Heap {
  static allocate(bytes: usize): usize {
    acquireHeapLock();
    let heapPtr = atomicLoad<i32>(HEAP_DEFAULT_ADDR as i32*, 0) as usize;
    if (heapPtr == 0) {
      let h = new HeapAllocator();
      heapPtr = h as usize;
      atomicStore<i32>(HEAP_DEFAULT_ADDR as i32*, heapPtr as i32, 0);
    }
    let res = (heapPtr as HeapAllocator).allocate(bytes);
    releaseHeapLock();
    return res;
  }

  static deallocate(ptr: usize): void {
    if (ptr == 0) return;
    acquireHeapLock();
    let heapPtr = atomicLoad<i32>(HEAP_DEFAULT_ADDR as i32*, 0) as usize;
    if (heapPtr != 0) {
      (heapPtr as HeapAllocator).free(ptr);
    }
    releaseHeapLock();
  }
}

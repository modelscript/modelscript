// SPDX-License-Identifier: AGPL-3.0-or-later
// O(1) Two-Level Segregated Fit (TLSF) general-purpose allocator (`HeapAllocator implements Allocator`).
// Supports bounded O(1) `allocate`, `free` (double-free guard + O(1) boundary-tag coalescing),
// and `reallocate` (including shrink splitting and in-place forward expansion).
import { copyBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { alignUpPowerOfTwo } from "@modelscript/std/core/num";
import { Allocator } from "@modelscript/std/mem/allocator";

// Shared low-memory control slots (above arena.ms's 512..527, below the 1024-byte data segment).
const HEAP_DEFAULT_ADDR: usize = 528;
const HEAP_LOCK_ADDR: usize = 536;
const HEAP_SPIN_LIMIT: i32 = 64;

// Futex-backed lock matching `sync/mutex.ms`: bounded spinning (`threadYield`) then `atomicWait32`
// on contention (`0 = unlocked`, `1 = locked`), and `atomicExchange` + `atomicNotify` on release.
function acquireHeapLock(): void {
  unsafe {
    let lockPtr = HEAP_LOCK_ADDR as i32*;
    if (atomicCas<i32>(lockPtr, 0, 1, 0) == 0) return;
    let spins: i32 = 0;
    while (atomicCas<i32>(lockPtr, 0, 1, 0) != 0) {
      if (spins < HEAP_SPIN_LIMIT) {
        spins += 1;
        threadYield();
      } else {
        atomicWait32(lockPtr, 1, -1);
        spins = 0;
      }
    }
  }
}

function releaseHeapLock(): void {
  unsafe {
    let lockPtr = HEAP_LOCK_ADDR as i32*;
    if (atomicExchange<i32>(lockPtr, 0, 0) != 0) {
      atomicNotify(lockPtr, 1);
    }
  }
}

// TLSF configuration:
//   - Alignment: 8 bytes (ALIGN_LOG2 = 3)
//   - Second-level linear subdivisions: 16 (SL_LOG2 = 4)
//   - First-level classes: 26 (fl = 0 covers [0, 128), fl = 1..25 cover [2^(fl+6), 2^(fl+7)), up to 4 GiB)
//   - Minimum payload size: 16 bytes (always fits `nextFree` + `prevFree` on both 32-bit and 64-bit)
const SL_INDEX_COUNT_LOG2: i32 = 4;
const SL_INDEX_COUNT: i32 = 16;
const FL_INDEX_COUNT: i32 = 26;
const SMALL_BLOCK_SIZE: usize = 128;
const MIN_BLOCK_SIZE: usize = 16;

// Low 3 bits of sizeAndFlags (always 0 for 8-byte-aligned payload sizes).
const FLAG_FREE: usize = 1;
const FLAG_SENTINEL: usize = 4;
const FLAG_MASK: usize = 7;

// Control block layout (embedded at start of first grown chunk, never calls arena `alloc`):
//   offset 0:                  flBitmap (u32)
//   offset 4:                  slBitmap[FL_INDEX_COUNT] (u32 each, 104 bytes -> ends at 108)
//   offset 112:                heads[FL_INDEX_COUNT * SL_INDEX_COUNT] (usize each)
const CTRL_SL_OFFSET: usize = 4;
const CTRL_HEADS_OFFSET: usize = 112;

function controlSize(): usize {
  let numHeads = (FL_INDEX_COUNT * SL_INDEX_COUNT) as usize;
  return alignUpPowerOfTwo(CTRL_HEADS_OFFSET + numHeads * (sizeof(usize) as usize), 8);
}

function ctrlFlBitmap(ctrl: usize): u32 {
  unsafe {
    return (ctrl as u32*)[0];
  }
}

function setCtrlFlBitmap(ctrl: usize, bm: u32): void {
  unsafe {
    (ctrl as u32*)[0] = bm;
  }
}

function ctrlSlBitmap(ctrl: usize, fl: i32): u32 {
  unsafe {
    return ((ctrl + CTRL_SL_OFFSET + ((fl as usize) << 2)) as u32*)[0];
  }
}

function setCtrlSlBitmap(ctrl: usize, fl: i32, bm: u32): void {
  unsafe {
    ((ctrl + CTRL_SL_OFFSET + ((fl as usize) << 2)) as u32*)[0] = bm;
  }
}

function ctrlHeadPtr(ctrl: usize, fl: i32, sl: i32): usize* {
  let idx = ((fl * SL_INDEX_COUNT + sl) as usize);
  unsafe {
    return (ctrl + CTRL_HEADS_OFFSET + idx * (sizeof(usize) as usize)) as usize*;
  }
}

function ctrlHead(ctrl: usize, fl: i32, sl: i32): usize {
  unsafe {
    return ctrlHeadPtr(ctrl, fl, sl)[0];
  }
}

function setCtrlHead(ctrl: usize, fl: i32, sl: i32, hdr: usize): void {
  unsafe {
    ctrlHeadPtr(ctrl, fl, sl)[0] = hdr;
  }
}

// Strictly O(1) 5-step bit scans (no loops, no external builtins required).
function findLastSetU32(x: u32): i32 {
  if (x == 0u32) return -1;
  let r: i32 = 0;
  let v = x;
  if ((v & 0xFFFF0000u32) != 0u32) {
    v = v >> 16;
    r += 16;
  }
  if ((v & 0x0000FF00u32) != 0u32) {
    v = v >> 8;
    r += 8;
  }
  if ((v & 0x000000F0u32) != 0u32) {
    v = v >> 4;
    r += 4;
  }
  if ((v & 0x0000000Cu32) != 0u32) {
    v = v >> 2;
    r += 2;
  }
  if ((v & 0x00000002u32) != 0u32) {
    r += 1;
  }
  return r;
}

function findFirstSetU32(x: u32): i32 {
  if (x == 0u32) return -1;
  let lowest = x & (0u32 - x);
  return findLastSetU32(lowest);
}

function findLastSetUsize(x: usize): i32 {
  if (sizeof(usize) > 4) {
    let hi = ((x as u64) >> 32) as u32;
    if (hi != 0u32) return 32 + findLastSetU32(hi);
  }
  return findLastSetU32(x as u32);
}

// Boundary-tag block header (2 * sizeof(usize): 8 bytes on 32-bit, 16 bytes on 64-bit):
//   offset 0:              prevPhys (usize: header pointer of previous physical block, or 0)
//   offset sizeof(usize):  sizeAndFlags (usize: payload size | FLAG_FREE | FLAG_SENTINEL)
// Free blocks store doubly-linked list pointers at payload offsets 0 and sizeof(usize):
//   payload + 0:              nextFree (usize)
//   payload + sizeof(usize):  prevFree (usize)
function blockHeaderSize(): usize {
  return (sizeof(usize) as usize) * 2;
}

function blockPrevPhys(hdr: usize): usize {
  unsafe {
    return (hdr as usize*)[0];
  }
}

function setBlockPrevPhys(hdr: usize, prv: usize): void {
  unsafe {
    (hdr as usize*)[0] = prv;
  }
}

function blockSizeAndFlags(hdr: usize): usize {
  unsafe {
    return ((hdr + (sizeof(usize) as usize)) as usize*)[0];
  }
}

function setBlockSizeAndFlags(hdr: usize, val: usize): void {
  unsafe {
    ((hdr + (sizeof(usize) as usize)) as usize*)[0] = val;
  }
}

function blockSize(hdr: usize): usize {
  return blockSizeAndFlags(hdr) & ~FLAG_MASK;
}

function blockIsFree(hdr: usize): bool {
  return (blockSizeAndFlags(hdr) & FLAG_FREE) != 0;
}

function blockIsSentinel(hdr: usize): bool {
  return (blockSizeAndFlags(hdr) & FLAG_SENTINEL) != 0;
}

function blockNextPhys(hdr: usize, hdrSize: usize): usize {
  return hdr + hdrSize + blockSize(hdr);
}

function blockNextFree(hdr: usize, hdrSize: usize): usize {
  unsafe {
    return ((hdr + hdrSize) as usize*)[0];
  }
}

function setBlockNextFree(hdr: usize, hdrSize: usize, nxt: usize): void {
  unsafe {
    ((hdr + hdrSize) as usize*)[0] = nxt;
  }
}

function blockPrevFree(hdr: usize, hdrSize: usize): usize {
  unsafe {
    return ((hdr + hdrSize + (sizeof(usize) as usize)) as usize*)[0];
  }
}

function setBlockPrevFree(hdr: usize, hdrSize: usize, prv: usize): void {
  unsafe {
    ((hdr + hdrSize + (sizeof(usize) as usize)) as usize*)[0] = prv;
  }
}

// Packs `(fl, sl)` into `(fl << 8) | sl`.
function mappingInsert(size: usize): i32 {
  if (size < SMALL_BLOCK_SIZE) {
    return (size >> 3) as i32;
  }
  let msb = findLastSetUsize(size);
  let fl = msb - 6;
  if (fl >= FL_INDEX_COUNT) {
    return ((FL_INDEX_COUNT - 1) << 8) | (SL_INDEX_COUNT - 1);
  }
  let shift = (msb - SL_INDEX_COUNT_LOG2) as usize;
  let sl = ((size >> shift) ^ (SL_INDEX_COUNT as usize)) as i32;
  return (fl << 8) | sl;
}

// Rounds `size` up to the next TLSF bin boundary so any block in that bin is >= `size`.
function mappingSearch(size: usize): i32 {
  let s = size;
  if (s >= SMALL_BLOCK_SIZE) {
    let msb = findLastSetUsize(s);
    if (msb - 6 < FL_INDEX_COUNT) {
      let shift = (msb - SL_INDEX_COUNT_LOG2) as usize;
      let round = ((1 as usize) << shift) - 1;
      let rounded = s + round;
      if (rounded >= s) s = rounded;
    }
  }
  return mappingInsert(s);
}

function insertFreeBlock(ctrl: usize, hdr: usize, hdrSize: usize): void {
  let flsl = mappingInsert(blockSize(hdr));
  let fl = flsl >> 8;
  let sl = flsl & 255;
  let head = ctrlHead(ctrl, fl, sl);
  setBlockPrevFree(hdr, hdrSize, 0);
  setBlockNextFree(hdr, hdrSize, head);
  if (head != 0) {
    setBlockPrevFree(head, hdrSize, hdr);
  }
  setCtrlHead(ctrl, fl, sl, hdr);
  let slBit = (1u32) << (sl as u32);
  let slMap = ctrlSlBitmap(ctrl, fl) | slBit;
  setCtrlSlBitmap(ctrl, fl, slMap);
  let flBit = (1u32) << (fl as u32);
  setCtrlFlBitmap(ctrl, ctrlFlBitmap(ctrl) | flBit);
}

function removeFreeBlock(ctrl: usize, hdr: usize, hdrSize: usize): void {
  let flsl = mappingInsert(blockSize(hdr));
  let fl = flsl >> 8;
  let sl = flsl & 255;
  let prv = blockPrevFree(hdr, hdrSize);
  let nxt = blockNextFree(hdr, hdrSize);
  if (nxt != 0) {
    setBlockPrevFree(nxt, hdrSize, prv);
  }
  if (prv != 0) {
    setBlockNextFree(prv, hdrSize, nxt);
  } else {
    setCtrlHead(ctrl, fl, sl, nxt);
    if (nxt == 0) {
      let slBit = (1u32) << (sl as u32);
      let slMap = ctrlSlBitmap(ctrl, fl) & ~slBit;
      setCtrlSlBitmap(ctrl, fl, slMap);
      if (slMap == 0u32) {
        let flBit = (1u32) << (fl as u32);
        setCtrlFlBitmap(ctrl, ctrlFlBitmap(ctrl) & ~flBit);
      }
    }
  }
}

function findSuitableBlock(ctrl: usize, flStart: i32, slStart: i32): usize {
  let fl = flStart;
  let slMap = ctrlSlBitmap(ctrl, fl) & (0xFFFFFFFFu32 << (slStart as u32));
  if (slMap == 0u32) {
    let flMap = ctrlFlBitmap(ctrl) & (0xFFFFFFFEu32 << (flStart as u32));
    if (flMap == 0u32) return 0;
    fl = findFirstSetU32(flMap);
    slMap = ctrlSlBitmap(ctrl, fl);
  }
  let sl = findFirstSetU32(slMap);
  if (sl < 0) return 0;
  return ctrlHead(ctrl, fl, sl);
}

export class HeapAllocator implements Allocator {
  controlPtr: usize;
  lastSentinel: usize;

  constructor() {
    this.controlPtr = 0;
    this.lastSentinel = 0;
  }

  growHeap(minBytes: usize): usize {
    let hdrSize = blockHeaderSize();
    let ctrlBytes = controlSize() if this.controlPtr == 0 else (0 as usize);
    let overhead = ctrlBytes + hdrSize * 2;
    let total = minBytes + overhead;
    if (total < minBytes) return 0;
    let rounded = total + 65535;
    if (rounded < total) return 0;
    let pagesU = rounded >> 16;
    if (pagesU == 0 || pagesU > (65536 as usize)) return 0;
    let pages = pagesU as i32;
    if (pages < 1) return 0;
    let prev = memory.grow(pages);
    if (prev < 0) return 0;
    let chunkBase = (prev as usize) << 16;
    let chunkBytes = (pages as usize) << 16;
    let chunkEnd = chunkBase + chunkBytes;
    if (chunkEnd <= chunkBase || chunkBytes <= overhead) return 0;

    // Fast merge when the new pages are physically contiguous with our previous sentinel.
    if (this.controlPtr != 0 && this.lastSentinel != 0 && chunkBase == this.lastSentinel + hdrSize) {
      let hdr = this.lastSentinel;
      let newSentinel = chunkEnd - hdrSize;
      let addedFreeSize = newSentinel - (hdr + hdrSize);
      let prv = blockPrevPhys(hdr);
      if (prv != 0 && blockIsFree(prv)) {
        removeFreeBlock(this.controlPtr, prv, hdrSize);
        let mergedSize = blockSize(prv) + hdrSize + addedFreeSize;
        setBlockSizeAndFlags(prv, mergedSize | FLAG_FREE);
        setBlockPrevPhys(newSentinel, prv);
        setBlockSizeAndFlags(newSentinel, FLAG_SENTINEL);
        this.lastSentinel = newSentinel;
        insertFreeBlock(this.controlPtr, prv, hdrSize);
        return prv;
      }
      setBlockSizeAndFlags(hdr, addedFreeSize | FLAG_FREE);
      setBlockPrevPhys(newSentinel, hdr);
      setBlockSizeAndFlags(newSentinel, FLAG_SENTINEL);
      this.lastSentinel = newSentinel;
      insertFreeBlock(this.controlPtr, hdr, hdrSize);
      return hdr;
    }

    let dataStart: usize = 0;
    if (this.controlPtr == 0) {
      this.controlPtr = chunkBase;
      zeroBytes(chunkBase, ctrlBytes);
      dataStart = ctrlBytes;
    }
    let hdr = chunkBase + dataStart;
    let newSentinel = chunkEnd - hdrSize;
    if (newSentinel <= hdr + hdrSize) return 0;
    let freeSize = newSentinel - (hdr + hdrSize);
    setBlockPrevPhys(hdr, 0);
    setBlockSizeAndFlags(hdr, freeSize | FLAG_FREE);
    setBlockPrevPhys(newSentinel, hdr);
    setBlockSizeAndFlags(newSentinel, FLAG_SENTINEL);
    this.lastSentinel = newSentinel;
    insertFreeBlock(this.controlPtr, hdr, hdrSize);
    return hdr;
  }

  allocate(bytes: usize): usize {
    let hdrSize = blockHeaderSize();
    let req = bytes if bytes > 0 else 8;
    let want = alignUpPowerOfTwo(req, 8);
    if (want == 0 || want < req) return 0;
    if (want < MIN_BLOCK_SIZE) want = MIN_BLOCK_SIZE;

    let blk: usize = 0;
    if (this.controlPtr != 0) {
      let sFlsl = mappingSearch(want);
      blk = findSuitableBlock(this.controlPtr, sFlsl >> 8, sFlsl & 255);
      // O(1) exact-bin check so a fitting block at the head of the unrounded bin is reused.
      if (blk == 0) {
        let iFlsl = mappingInsert(want);
        let cand = ctrlHead(this.controlPtr, iFlsl >> 8, iFlsl & 255);
        if (cand != 0 && blockSize(cand) >= want) {
          blk = cand;
        }
      }
    }
    if (blk == 0) {
      let grown = this.growHeap(want);
      if (grown == 0) return 0;
      if (blockSize(grown) < want) return 0;
      blk = grown;
    }

    let ctrl = this.controlPtr;
    let avail = blockSize(blk);
    if (avail < want) {
      let grown = this.growHeap(want);
      if (grown == 0 || blockSize(grown) < want) return 0;
      blk = grown;
      avail = blockSize(blk);
    }
    removeFreeBlock(ctrl, blk, hdrSize);
    if (avail - want >= hdrSize + MIN_BLOCK_SIZE) {
      let split = blk + hdrSize + want;
      let after = blockNextPhys(blk, hdrSize);
      let remSize = avail - want - hdrSize;
      setBlockSizeAndFlags(blk, want);
      setBlockPrevPhys(split, blk);
      setBlockSizeAndFlags(split, remSize | FLAG_FREE);
      setBlockPrevPhys(after, split);
      insertFreeBlock(ctrl, split, hdrSize);
    } else {
      setBlockSizeAndFlags(blk, avail);
    }
    let payload = blk + hdrSize;
    zeroBytes(payload, want);
    return payload;
  }

  free(ptr: usize): void {
    if (ptr == 0 || this.controlPtr == 0) return;
    let hdrSize = blockHeaderSize();
    if (ptr < hdrSize) return;
    let hdr = ptr - hdrSize;
    if (blockIsFree(hdr) || blockIsSentinel(hdr)) return;
    let ctrl = this.controlPtr;
    let sz = blockSize(hdr);
    setBlockSizeAndFlags(hdr, sz | FLAG_FREE);

    // O(1) forward coalesce.
    let nxt = blockNextPhys(hdr, hdrSize);
    if (!blockIsSentinel(nxt) && blockIsFree(nxt)) {
      removeFreeBlock(ctrl, nxt, hdrSize);
      let after = blockNextPhys(nxt, hdrSize);
      sz = sz + hdrSize + blockSize(nxt);
      setBlockSizeAndFlags(hdr, sz | FLAG_FREE);
      setBlockPrevPhys(after, hdr);
    }

    // O(1) backward coalesce.
    let prv = blockPrevPhys(hdr);
    if (prv != 0 && blockIsFree(prv)) {
      removeFreeBlock(ctrl, prv, hdrSize);
      let after = blockNextPhys(hdr, hdrSize);
      let mergedSize = blockSize(prv) + hdrSize + sz;
      setBlockSizeAndFlags(prv, mergedSize | FLAG_FREE);
      setBlockPrevPhys(after, prv);
      hdr = prv;
    }

    insertFreeBlock(ctrl, hdr, hdrSize);
  }

  reallocate(ptr: usize, newBytes: usize): usize {
    if (ptr == 0) return this.allocate(newBytes);
    if (this.controlPtr == 0) return 0;
    let hdrSize = blockHeaderSize();
    if (ptr < hdrSize) return 0;
    let hdr = ptr - hdrSize;
    if (blockIsFree(hdr) || blockIsSentinel(hdr)) return 0;
    let oldSize = blockSize(hdr);
    let req = newBytes if newBytes > 0 else 8;
    let want = alignUpPowerOfTwo(req, 8);
    if (want == 0 || want < req) return 0;
    if (want < MIN_BLOCK_SIZE) want = MIN_BLOCK_SIZE;

    let ctrl = this.controlPtr;

    // Shrink or keep same size, returning excess tail to the free lists.
    if (oldSize >= want) {
      if (oldSize - want >= hdrSize + MIN_BLOCK_SIZE) {
        let split = hdr + hdrSize + want;
        let after = blockNextPhys(hdr, hdrSize);
        let remSize = oldSize - want - hdrSize;
        setBlockSizeAndFlags(hdr, want);
        setBlockPrevPhys(split, hdr);
        setBlockSizeAndFlags(split, remSize | FLAG_FREE);
        setBlockPrevPhys(after, split);
        if (!blockIsSentinel(after) && blockIsFree(after)) {
          removeFreeBlock(ctrl, after, hdrSize);
          let after2 = blockNextPhys(after, hdrSize);
          remSize = remSize + hdrSize + blockSize(after);
          setBlockSizeAndFlags(split, remSize | FLAG_FREE);
          setBlockPrevPhys(after2, split);
        }
        insertFreeBlock(ctrl, split, hdrSize);
      }
      return ptr;
    }

    // Attempt O(1) in-place expansion into an adjacent free physical block.
    let nxt = blockNextPhys(hdr, hdrSize);
    if (!blockIsSentinel(nxt) && blockIsFree(nxt)) {
      let combined = oldSize + hdrSize + blockSize(nxt);
      if (combined >= want) {
        removeFreeBlock(ctrl, nxt, hdrSize);
        let after = blockNextPhys(nxt, hdrSize);
        if (combined - want >= hdrSize + MIN_BLOCK_SIZE) {
          let split = hdr + hdrSize + want;
          let remSize = combined - want - hdrSize;
          setBlockSizeAndFlags(hdr, want);
          setBlockPrevPhys(split, hdr);
          setBlockSizeAndFlags(split, remSize | FLAG_FREE);
          setBlockPrevPhys(after, split);
          insertFreeBlock(ctrl, split, hdrSize);
          zeroBytes(ptr + oldSize, want - oldSize);
        } else {
          setBlockSizeAndFlags(hdr, combined);
          setBlockPrevPhys(after, hdr);
          zeroBytes(ptr + oldSize, combined - oldSize);
        }
        return ptr;
      }
    }

    // Fallback: allocate new block, copy payload, free old block.
    let fresh = this.allocate(want);
    if (fresh == 0) return 0;
    copyBytes(fresh, ptr, oldSize);
    this.free(ptr);
    return fresh;
  }
}

// Static TLSF allocator policy for `new<Heap> T(...)`.
// Synchronized via a low-memory futex-backed lock matching `sync/mutex.ms`.
export class Heap {
  static allocate(bytes: usize): usize {
    acquireHeapLock();
    let res: usize = 0;
    unsafe {
      let heapPtr = (atomicLoad<i32>(HEAP_DEFAULT_ADDR as i32*, 0) as u32) as usize;
      if (heapPtr == 0) {
        let h = new HeapAllocator();
        heapPtr = h as usize;
        atomicStore<i32>(HEAP_DEFAULT_ADDR as i32*, heapPtr as i32, 0);
      }
      res = (heapPtr as HeapAllocator).allocate(bytes);
    }
    releaseHeapLock();
    return res;
  }

  static deallocate(ptr: usize): void {
    if (ptr == 0) return;
    acquireHeapLock();
    unsafe {
      let heapPtr = (atomicLoad<i32>(HEAP_DEFAULT_ADDR as i32*, 0) as u32) as usize;
      if (heapPtr != 0) {
        (heapPtr as HeapAllocator).free(ptr);
      }
    }
    releaseHeapLock();
  }

  static reallocate(ptr: usize, newBytes: usize): usize {
    acquireHeapLock();
    let res: usize = 0;
    unsafe {
      let heapPtr = (atomicLoad<i32>(HEAP_DEFAULT_ADDR as i32*, 0) as u32) as usize;
      if (heapPtr == 0) {
        let h = new HeapAllocator();
        heapPtr = h as usize;
        atomicStore<i32>(HEAP_DEFAULT_ADDR as i32*, heapPtr as i32, 0);
      }
      res = (heapPtr as HeapAllocator).reallocate(ptr, newBytes);
    }
    releaseHeapLock();
    return res;
  }
}

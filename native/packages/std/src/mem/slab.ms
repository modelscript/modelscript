// SPDX-License-Identifier: AGPL-3.0-or-later
// Fixed-size O(1) slab allocator (`SlabAllocator implements Allocator`).
// Uses intrusive freelists over slab chunks carved from linear memory (no arena `alloc` dependency)
// with per-slot state tags for O(1) double-free detection.
import { zeroBytes } from "@modelscript/std/mem/bytes";
import { alignUpPowerOfTwo } from "@modelscript/std/core/num";
import { Allocator } from "@modelscript/std/mem/allocator";

// Each slot starts with an 8-byte header storing its allocation state tag.
const SLAB_HDR_SIZE: usize = 8;
const SLAB_STATE_FREE: u32 = 0x51ABF8EEu32;
const SLAB_STATE_USED: u32 = 0x51AB05EDu32;

function slotState(hdr: usize): u32 {
  unsafe {
    return (hdr as u32*)[0];
  }
}

function setSlotState(hdr: usize, state: u32): void {
  unsafe {
    (hdr as u32*)[0] = state;
  }
}

export class SlabAllocator implements Allocator {
  blockSize: usize;
  slotSize: usize;
  blocksPerSlab: usize;
  freeHead: usize;
  pageCursor: usize;
  pageLimit: usize;
  used: usize;
  cap: usize;

  constructor(blockSize: usize, blocksPerSlab: usize) {
    let req = blockSize if blockSize > 0 else 8;
    let aligned = alignUpPowerOfTwo(req, 8);
    if (aligned < 8) aligned = 8;
    this.blockSize = blockSize;
    this.slotSize = aligned;
    this.blocksPerSlab = blocksPerSlab if blocksPerSlab > 0 else 1;
    this.freeHead = 0;
    this.pageCursor = 0;
    this.pageLimit = 0;
    this.used = 0;
    this.cap = 0;
  }

  private growSlab(): bool {
    let stride = SLAB_HDR_SIZE + this.slotSize;
    if (stride < this.slotSize) return false;
    let slabBytes = this.blocksPerSlab * stride;
    if (slabBytes / stride != this.blocksPerSlab) return false;

    if (this.pageCursor == 0 || this.pageLimit - this.pageCursor < slabBytes) {
      let rounded = slabBytes + 65535;
      if (rounded < slabBytes) return false;
      let pagesU = rounded >> 16;
      if (pagesU == 0 || pagesU > (65536 as usize)) return false;
      let pages = pagesU as i32;
      if (pages < 1) return false;
      let prev = memory.grow(pages);
      if (prev < 0) return false;
      let base = (prev as usize) << 16;
      let chunkBytes = (pages as usize) << 16;
      let limit = base + chunkBytes;
      if (limit <= base || chunkBytes < slabBytes) return false;
      this.pageCursor = base;
      this.pageLimit = limit;
    }

    // Link slots in reverse order so allocations proceed from low to high address.
    let base = this.pageCursor;
    let i = this.blocksPerSlab;
    while (i > 0) {
      i -= 1;
      let hdr = base + i * stride;
      let payload = hdr + SLAB_HDR_SIZE;
      setSlotState(hdr, SLAB_STATE_FREE);
      unsafe {
        (payload as usize*)[0] = this.freeHead;
      }
      this.freeHead = payload;
    }
    this.pageCursor = base + slabBytes;
    this.cap = this.cap + this.blocksPerSlab;
    return true;
  }

  allocate(bytes: usize): usize {
    if (bytes > this.blockSize) return 0;
    if (this.freeHead == 0) {
      if (!this.growSlab()) return 0;
    }
    let payload = this.freeHead;
    let hdr = payload - SLAB_HDR_SIZE;
    unsafe {
      this.freeHead = (payload as usize*)[0];
    }
    setSlotState(hdr, SLAB_STATE_USED);
    zeroBytes(payload, this.slotSize);
    this.used = this.used + 1;
    return payload;
  }

  free(ptr: usize): void {
    if (ptr == 0) return;
    let hdr = ptr - SLAB_HDR_SIZE;
    if (slotState(hdr) != SLAB_STATE_USED) return;
    setSlotState(hdr, SLAB_STATE_FREE);
    unsafe {
      (ptr as usize*)[0] = this.freeHead;
    }
    this.freeHead = ptr;
    if (this.used > 0) this.used = this.used - 1;
  }

  reallocate(ptr: usize, newBytes: usize): usize {
    if (ptr == 0) return this.allocate(newBytes);
    if (newBytes <= this.blockSize) return ptr;
    return 0;
  }

  usedCount(): usize {
    return this.used;
  }

  capacity(): usize {
    return this.cap;
  }
}

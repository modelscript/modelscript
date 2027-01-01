// SPDX-License-Identifier: AGPL-3.0-or-later
// Fixed-size O(1) slab allocator (`SlabAllocator implements Allocator`) and
// fixed-capacity typed slab pool (`Slab<T>`).
// Uses intrusive freelists over slab chunks carved from linear memory (no arena `alloc` dependency)
// with per-slot state tags for O(1) double-free detection.
import { Closeable } from "@modelscript/std/core/closeable";
import { copyBytes, zeroBytes } from "@modelscript/std/mem/bytes";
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

const SLAB_STATE_CLOSED: u32 = 0x51ABC105u32;

// Fixed-capacity typed O(1) slab pool.
// `alloc(init)` returns `null` when exhausted or closed instead of panicking or writing `0x0`.
export class Slab<T> implements Closeable {
  private base: usize;
  private end: usize;
  private elemSize: usize;
  private slotSize: usize;
  private stride: usize;
  private cap: usize;
  private used: usize;
  private freeHead: usize;
  private closed: bool;

  constructor(capacity: usize) {
    let rawSize = sizeof(T) as usize;
    let req = rawSize if rawSize > 0 else 8;
    let aligned = alignUpPowerOfTwo(req, 8);
    if (aligned < 8) aligned = 8;
    let strideVal = SLAB_HDR_SIZE + aligned;

    this.base = 0;
    this.end = 0;
    this.elemSize = rawSize;
    this.slotSize = aligned;
    this.stride = strideVal;
    this.cap = 0;
    this.used = 0;
    this.freeHead = 0;
    this.closed = false;

    if (capacity == 0 || strideVal < aligned) return;
    let slabBytes = capacity * strideVal;
    if (slabBytes / strideVal != capacity) return;

    let rounded = slabBytes + 65535;
    if (rounded < slabBytes) return;
    let pagesU = rounded >> 16;
    if (pagesU == 0 || pagesU > (65536 as usize)) return;
    let pages = pagesU as i32;
    if (pages < 1) return;

    let prev = memory.grow(pages);
    if (prev < 0) return;
    let chunkBase = (prev as usize) << 16;
    let chunkBytes = (pages as usize) << 16;
    let chunkEnd = chunkBase + chunkBytes;
    if (chunkEnd <= chunkBase || chunkBytes < slabBytes) return;

    // Link slots in reverse order so allocations proceed from low to high address.
    let i = capacity;
    while (i > 0) {
      i -= 1;
      let hdr = chunkBase + i * strideVal;
      let payload = hdr + SLAB_HDR_SIZE;
      setSlotState(hdr, SLAB_STATE_FREE);
      unsafe {
        (payload as usize*)[0] = this.freeHead;
      }
      this.freeHead = payload;
    }
    this.base = chunkBase;
    this.end = chunkBase + slabBytes;
    this.cap = capacity;
  }

  private popSlotPayload(): usize {
    if (this.closed || this.freeHead == 0) return 0;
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

  private releaseSlotPtr(ptr: usize): bool {
    if (this.closed || ptr == 0 || this.base == 0) return false;
    let firstPayload = this.base + SLAB_HDR_SIZE;
    if (ptr < firstPayload || ptr >= this.end) return false;
    let off = ptr - firstPayload;
    if ((off % this.stride) != 0) return false;
    let hdr = ptr - SLAB_HDR_SIZE;
    if (slotState(hdr) != SLAB_STATE_USED) return false;
    setSlotState(hdr, SLAB_STATE_FREE);
    unsafe {
      (ptr as usize*)[0] = this.freeHead;
    }
    this.freeHead = ptr;
    if (this.used > 0) this.used = this.used - 1;
    return true;
  }

  // Fallible allocation: returns `null` when exhausted or closed (never panics or writes `0x0`).
  alloc(init: T): T? {
    let payload = this.popSlotPayload();
    if (payload == 0) return null;
    if (this.elemSize > 0) {
      copyBytes(payload, init as usize, this.elemSize);
    }
    unsafe {
      return payload as T;
    }
  }

  // Safe in-place emplacement: reserves a zeroed slot and constructs `init` directly
  // in the slot without an intermediate heap allocation or extra copy; returns `null`
  // when exhausted or closed.
  emplace(init: T): T? {
    let payload = this.popSlotPayload();
    if (payload == 0) return null;
    if (this.elemSize > 0) {
      unsafe {
        let ptr = payload as T*;
        ptr[0] = init;
      }
    }
    unsafe {
      return payload as T;
    }
  }

  // Safe pointer-level in-place emplacement: reserves a zeroed slot and returns `T*?`
  // for direct field-by-field initialization (supports pinned `MustClose` structs).
  emplacePtr(): T*? {
    let payload = this.popSlotPayload();
    if (payload == 0) return null;
    unsafe {
      return payload as T*;
    }
  }

  // Returns slot to the freelist; ignores foreign pointers and double-frees at runtime.
  // Note: if `T` owns external resources / implements `Closeable`, close `item` before calling `free`
  // (Wave B2 will wire automatic cleanup hooks once `Closeable` lands in `@modelscript/std/core`).
  free(item: T): void {
    let _ = this.releaseSlotPtr(item as usize);
  }

  // Pointer-level fallible allocation helper for callers managing raw slot addresses.
  allocRaw(): usize {
    return this.popSlotPayload();
  }

  // Pointer-level release helper paired with `allocRaw()`.
  freeRaw(ptr: usize): void {
    let _ = this.releaseSlotPtr(ptr);
  }

  // Typed pointer-level fallible allocation: writes `init` into a slab slot and returns `T*?`
  // (`null` when exhausted or closed).
  allocPtr(init: T): T*? {
    let payload = this.popSlotPayload();
    if (payload == 0) return null;
    unsafe {
      let ptr = payload as T*;
      ptr[0] = init;
      return ptr;
    }
  }

  // Typed pointer-level release helper paired with `allocPtr()`.
  freePtr(p: T*): void {
    let _ = this.releaseSlotPtr(p as usize);
  }

  // Idempotent close: invalidates all slot headers and prevents future allocations/frees.
  close(): void {
    if (this.closed) return;
    this.closed = true;
    let i: usize = 0;
    while (i < this.cap) {
      let hdr = this.base + i * this.stride;
      setSlotState(hdr, SLAB_STATE_CLOSED);
      i = i + 1;
    }
    this.freeHead = 0;
    this.used = 0;
  }

  containsPtr(ptr: usize): bool {
    if (ptr == 0 || this.base == 0) return false;
    let firstPayload = this.base + SLAB_HDR_SIZE;
    if (ptr < firstPayload || ptr >= this.end) return false;
    return ((ptr - firstPayload) % this.stride) == 0;
  }

  usedCount(): usize {
    return this.used;
  }

  capacity(): usize {
    return this.cap;
  }

  available(): usize {
    if (this.closed || this.used >= this.cap) return 0;
    return this.cap - this.used;
  }

  isClosed(): bool {
    return this.closed;
  }
}

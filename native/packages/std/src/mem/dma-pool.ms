// SPDX-License-Identifier: AGPL-3.0-or-later
// Fixed-capacity, power-of-two aligned DMA descriptor pool (`DmaPool<T>`).
// Metadata (state tags and freelist index stack) is stored out-of-band before the aligned
// descriptor region so hardware descriptor payloads never carry software headers and every
// slot is strictly aligned to `alignment` (e.g., 64-byte cacheline or 4096-byte page).
import { Closeable } from "@modelscript/std/core/closeable";
import { copyBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { alignUpPowerOfTwo, isPowerOfTwo, nextPowerOfTwo } from "@modelscript/std/core/num";

const DMA_STATE_FREE: u32 = 0xD1A0F8EEu32;
const DMA_STATE_USED: u32 = 0xD1A005EDu32;
const DMA_STATE_CLOSED: u32 = 0xD1A0C105u32;

function normalizeDmaAlign(align: usize): usize {
  let req = align if align >= 8 else 8;
  if (isPowerOfTwo(req)) return req;
  let pow2 = nextPowerOfTwo(req);
  if (pow2 < req) return 0;
  return pow2;
}

export class DmaPool<T> implements Closeable {
  private rawBase: usize;
  private alignedBase: usize;
  private end: usize;
  private states: u32*;
  private freeStack: usize*;
  private freeTop: usize;
  private elemSize: usize;
  private alignBytes: usize;
  private stride: usize;
  private cap: usize;
  private used: usize;
  private physOffset: u64;
  private closed: bool;

  constructor(capacity: usize, alignment: usize) {
    let rawSize = sizeof(T) as usize;
    let elemSz = rawSize if rawSize > 0 else 8;
    let normAlign = normalizeDmaAlign(alignment);
    let strideVal = alignUpPowerOfTwo(elemSz, normAlign) if normAlign != 0 else 0;

    this.rawBase = 0;
    this.alignedBase = 0;
    this.end = 0;
    this.states = 0 as u32*;
    this.freeStack = 0 as usize*;
    this.freeTop = 0;
    this.elemSize = rawSize;
    this.alignBytes = normAlign;
    this.stride = strideVal;
    this.cap = 0;
    this.used = 0;
    this.physOffset = 0 as u64;
    this.closed = false;

    if (capacity == 0 || normAlign == 0 || strideVal < elemSz) return;

    // Out-of-band metadata: states[capacity] (u32) + freeStack[capacity] (usize).
    let statesBytes = capacity * 4;
    if (statesBytes / 4 != capacity) return;
    let stackElemBytes = sizeof(usize) as usize;
    let stackBytes = capacity * stackElemBytes;
    if (stackBytes / stackElemBytes != capacity) return;

    let stackOff = alignUpPowerOfTwo(statesBytes, stackElemBytes);
    if (stackOff < statesBytes) return;
    let metaBytes = stackOff + stackBytes;
    if (metaBytes < stackOff) return;

    let poolBytes = capacity * strideVal;
    if (poolBytes / strideVal != capacity) return;

    // Reserve up to `normAlign` extra bytes so `alignedBase` lands strictly aligned inside the chunk.
    let reserveWithAlign = metaBytes + normAlign;
    if (reserveWithAlign < metaBytes) return;
    let totalBytes = reserveWithAlign + poolBytes;
    if (totalBytes < reserveWithAlign) return;

    let rounded = totalBytes + 65535;
    if (rounded < totalBytes) return;
    let pagesU = rounded >> 16;
    if (pagesU == 0 || pagesU > (65536 as usize)) return;
    let pages = pagesU as i32;
    if (pages < 1) return;

    let prev = memory.grow(pages);
    if (prev < 0) return;

    let base = (prev as usize) << 16;
    let chunkBytes = (pages as usize) << 16;
    let chunkEnd = base + chunkBytes;
    if (chunkEnd <= base || chunkBytes < totalBytes) return;

    let metaEnd = base + metaBytes;
    let aligned = alignUpPowerOfTwo(metaEnd, normAlign);
    if (aligned < metaEnd) return;
    let regionEnd = aligned + poolBytes;
    if (regionEnd < aligned || regionEnd > chunkEnd) return;

    this.rawBase = base;
    this.alignedBase = aligned;
    this.end = regionEnd;
    unsafe {
      this.states = base as u32*;
      this.freeStack = (base + stackOff) as usize*;
      // Push indices in reverse so allocations hand out slots 0, 1, 2, ... in order.
      let i: usize = 0;
      while (i < capacity) {
        this.states[i] = DMA_STATE_FREE;
        this.freeStack[i] = capacity - 1 - i;
        i = i + 1;
      }
    }
    this.freeTop = capacity;
    this.cap = capacity;
  }

  private popSlotPayload(): usize {
    if (this.closed || this.freeTop == 0) return 0;
    let top = this.freeTop - 1;
    let idx: usize = 0;
    unsafe {
      idx = this.freeStack[top];
      this.states[idx] = DMA_STATE_USED;
    }
    this.freeTop = top;
    this.used = this.used + 1;
    let payload = this.alignedBase + idx * this.stride;
    zeroBytes(payload, this.stride);
    return payload;
  }

  private releaseSlotPtr(ptr: usize): bool {
    if (this.closed || ptr == 0 || this.alignedBase == 0) return false;
    if (ptr < this.alignedBase || ptr >= this.end) return false;
    let off = ptr - this.alignedBase;
    if ((off % this.stride) != 0) return false;
    let idx = off / this.stride;
    if (idx >= this.cap) return false;
    unsafe {
      if (this.states[idx] != DMA_STATE_USED) return false;
      this.states[idx] = DMA_STATE_FREE;
    }
    zeroBytes(ptr, this.stride);
    unsafe {
      this.freeStack[this.freeTop] = idx;
    }
    this.freeTop = this.freeTop + 1;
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

  // Returns descriptor slot to the pool; ignores invalid pointers and double-frees at runtime.
  // Note: if `T` owns external resources / implements `Closeable`, close `item` before calling `free`
  // (Wave B2 will wire automatic cleanup hooks once `Closeable` lands in `@modelscript/std/core`).
  free(item: T): void {
    let _ = this.releaseSlotPtr(item as usize);
  }

  // Pointer-level fallible allocation helper for callers managing raw descriptor addresses.
  allocRaw(): usize {
    return this.popSlotPayload();
  }

  // Pointer-level release helper paired with `allocRaw()`.
  freeRaw(ptr: usize): void {
    let _ = this.releaseSlotPtr(ptr);
  }

  // Idempotent close: marks all descriptor slots closed and prevents future allocations/frees.
  close(): void {
    if (this.closed) return;
    this.closed = true;
    unsafe {
      let i: usize = 0;
      while (i < this.cap) {
        this.states[i] = DMA_STATE_CLOSED;
        i = i + 1;
      }
    }
    this.freeTop = 0;
    this.used = 0;
  }

  // Virtual base address of the first aligned DMA descriptor slot (`0` if unallocated).
  baseAddress(): usize {
    return this.alignedBase;
  }

  // Sets the physical-minus-virtual address offset used by `physBase()` and `physAddress()`.
  setPhysOffset(offset: u64): void {
    this.physOffset = offset;
  }

  // Physical base address of the descriptor ring (`0` if unallocated).
  physBase(): u64 {
    if (this.alignedBase == 0) return 0 as u64;
    return (this.alignedBase as u64) + this.physOffset;
  }

  // Translates a descriptor pointer owned by this pool into a physical address (`0` if invalid).
  physAddress(ptr: usize): u64 {
    if (!this.containsPtr(ptr)) return 0 as u64;
    return (ptr as u64) + this.physOffset;
  }

  // Returns the slot index for a descriptor pointer owned by this pool, or `-1` otherwise.
  slotIndexOf(ptr: usize): isize {
    if (ptr == 0 || this.alignedBase == 0 || ptr < this.alignedBase || ptr >= this.end) return -1;
    let off = ptr - this.alignedBase;
    if ((off % this.stride) != 0) return -1;
    let idx = off / this.stride;
    if (idx >= this.cap) return -1;
    return idx as isize;
  }

  // Returns the aligned address of slot `idx`, or `0` if out of range or closed.
  slotAddress(idx: usize): usize {
    if (this.closed || idx >= this.cap || this.alignedBase == 0) return 0;
    return this.alignedBase + idx * this.stride;
  }

  containsPtr(ptr: usize): bool {
    return this.slotIndexOf(ptr) >= 0;
  }

  alignmentBytes(): usize {
    return this.alignBytes;
  }

  strideBytes(): usize {
    return this.stride;
  }

  capacity(): usize {
    return this.cap;
  }

  usedCount(): usize {
    return this.used;
  }

  available(): usize {
    return this.freeTop;
  }

  isClosed(): bool {
    return this.closed;
  }
}

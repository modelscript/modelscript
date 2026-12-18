// SPDX-License-Identifier: AGPL-3.0-or-later
// General-purpose free-list allocator (`HeapAllocator implements Allocator`) backed by linear memory.
// Supports `allocate`, `free` (with forward coalescing and block splitting), and `reallocate`.
import { copyBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { alignUpPowerOfTwo } from "@modelscript/std/core/num";
import { Allocator } from "@modelscript/std/mem/allocator";

// Every block starts with an 8-byte-aligned header (16 bytes on 32-bit, 24 bytes on 64-bit):
//   offset 0:                  payloadSize (usize)
//   offset sizeof(usize):      isFree (i32: 1 = free, 0 = allocated)
//   offset 2 * sizeof(usize):  nextBlock (usize: next block in address order, or 0)
function blockHeaderSize(): usize {
  return alignUpPowerOfTwo((sizeof(usize) as usize) * 3, 8);
}

function blockSize(hdr: usize): usize { return (hdr as usize*)[0]; }
function setBlockSize(hdr: usize, sz: usize): void { (hdr as usize*)[0] = sz; }
function blockIsFree(hdr: usize): bool { return ((hdr + (sizeof(usize) as usize)) as i32*)[0] != 0; }
function setBlockFree(hdr: usize, free: i32): void { ((hdr + (sizeof(usize) as usize)) as i32*)[0] = free; }
function blockNext(hdr: usize): usize { return ((hdr + (sizeof(usize) as usize) * 2) as usize*)[0]; }
function setBlockNext(hdr: usize, nxt: usize): void { ((hdr + (sizeof(usize) as usize) * 2) as usize*)[0] = nxt; }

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
    let pages = ((total + 65535) >> 16) as i32;
    if (pages < 1) pages = 1;
    let prev = memory.grow(pages);
    if (prev < 0) return 0;
    let hdr = (prev as usize) << 16;
    let chunkSize = ((pages as usize) << 16) - hdrSize;
    setBlockSize(hdr, chunkSize);
    setBlockFree(hdr, 1);
    setBlockNext(hdr, 0);
    if (this.lastBlock == 0) {
      this.firstBlock = hdr;
      this.lastBlock = hdr;
    } else {
      setBlockNext(this.lastBlock, hdr);
      this.lastBlock = hdr;
    }
    return hdr;
  }

  allocate(bytes: usize): usize {
    let hdrSize = blockHeaderSize();
    let want = alignUpPowerOfTwo(bytes if bytes > 0 else 8, 8);
    let cur = this.firstBlock;
    while (cur != 0) {
      if (blockIsFree(cur) && blockSize(cur) >= want) {
        let avail = blockSize(cur);
        // Split block if remainder can hold a header + at least 16 bytes.
        if (avail >= want + hdrSize + 16) {
          let split = cur + hdrSize + want;
          setBlockSize(split, avail - want - hdrSize);
          setBlockFree(split, 1);
          setBlockNext(split, blockNext(cur));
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
    setBlockFree(hdr, 1);
    // Coalesce contiguous free blocks forward.
    let nxt = blockNext(hdr);
    while (nxt != 0 && blockIsFree(nxt) && hdr + hdrSize + blockSize(hdr) == nxt) {
      setBlockSize(hdr, blockSize(hdr) + hdrSize + blockSize(nxt));
      setBlockNext(hdr, blockNext(nxt));
      if (this.lastBlock == nxt) this.lastBlock = hdr;
      nxt = blockNext(hdr);
    }
  }

  reallocate(ptr: usize, newBytes: usize): usize {
    if (ptr == 0) return this.allocate(newBytes);
    let hdr = ptr - blockHeaderSize();
    let oldSize = blockSize(hdr);
    let want = alignUpPowerOfTwo(newBytes if newBytes > 0 else 8, 8);
    if (oldSize >= want) return ptr;
    let fresh = this.allocate(want);
    if (fresh == 0) return 0;
    copyBytes(fresh, ptr, oldSize);
    this.free(ptr);
    return fresh;
  }
}

let gDefaultHeap: usize = 0;

// Static free-list allocator policy for `new<Heap> T(...)`.
export class Heap {
  static allocate(bytes: usize): usize {
    if (gDefaultHeap == 0) {
      let h = new HeapAllocator();
      gDefaultHeap = h as usize;
    }
    let heap = gDefaultHeap as HeapAllocator;
    return heap.allocate(bytes);
  }

  static deallocate(ptr: usize): void {
    if (gDefaultHeap == 0 || ptr == 0) return;
    (gDefaultHeap as HeapAllocator).free(ptr);
  }
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Comprehensive tests for O(1) TLSF `HeapAllocator`, `Heap` static policy, and `SlabAllocator`.
import { Heap, HeapAllocator, SlabAllocator } from "@modelscript/std/mem";

function fillBytesSeq(ptr: usize, len: usize, seed: u8): void {
  unsafe {
    let p = ptr as u8*;
    let i: usize = 0;
    while (i < len) {
      p[i] = ((seed as u32 + (i as u32) * 13u32) & 255u32) as u8;
      i += 1;
    }
  }
}

function checkBytesSeq(ptr: usize, len: usize, seed: u8): bool {
  unsafe {
    let p = ptr as u8*;
    let i: usize = 0;
    while (i < len) {
      let want = ((seed as u32 + (i as u32) * 13u32) & 255u32) as u8;
      if (p[i] != want) return false;
      i += 1;
    }
    return true;
  }
}

function checkZero(ptr: usize, len: usize): bool {
  unsafe {
    let p = ptr as u8*;
    let i: usize = 0;
    while (i < len) {
      if (p[i] != 0u8) return false;
      i += 1;
    }
    return true;
  }
}

export function test_tlsf_size_classes_and_alignment(): i32 {
  let h = new HeapAllocator();
  unsafe {
    let sizes: usize* = h.allocate(16 * sizeof(usize)) as usize*;
    if (sizes == 0) return 1;
    if (((sizes as usize) & 7) != 0) return 2;

    sizes[0] = 1;
    sizes[1] = 7;
    sizes[2] = 8;
    sizes[3] = 16;
    sizes[4] = 24;
    sizes[5] = 32;
    sizes[6] = 64;
    sizes[7] = 120;
    sizes[8] = 128;
    sizes[9] = 129;
    sizes[10] = 255;
    sizes[11] = 256;
    sizes[12] = 1000;
    sizes[13] = 4096;
    sizes[14] = 32768;
    sizes[15] = 131072;

    let ptrs = h.allocate(16 * sizeof(usize)) as usize*;
    if (ptrs == 0) return 3;

    // Allocate all size classes, verify alignment & zero-init, write unique pattern.
    for (let i = 0; i < 16; i += 1) {
      let sz = sizes[i];
      let p = h.allocate(sz);
      if (p == 0) return 10 + i;
      if ((p & 7) != 0) return 30 + i;
      let checkLen = sz if sz < 256 else (256 as usize);
      if (!checkZero(p, checkLen)) return 50 + i;
      fillBytesSeq(p, checkLen, (i * 17 + 3) as u8);
      ptrs[i] = p;
    }

    // Verify no overlap / corruption across all live blocks.
    for (let i = 0; i < 16; i += 1) {
      let sz = sizes[i];
      let checkLen = sz if sz < 256 else (256 as usize);
      if (!checkBytesSeq(ptrs[i], checkLen, (i * 17 + 3) as u8)) return 70 + i;
    }

    // Free in LIFO order.
    let j = 15;
    while (j >= 0) {
      h.free(ptrs[j]);
      j -= 1;
    }

    // Reallocate in FIFO order and verify reuse & integrity.
    for (let i = 0; i < 16; i += 1) {
      let sz = sizes[i];
      let p = h.allocate(sz);
      if (p == 0 || (p & 7) != 0) return 90 + i;
      let checkLen = sz if sz < 256 else (256 as usize);
      if (!checkZero(p, checkLen)) return 110 + i;
      fillBytesSeq(p, checkLen, (i * 23 + 9) as u8);
      ptrs[i] = p;
    }
    for (let i = 0; i < 16; i += 1) {
      let sz = sizes[i];
      let checkLen = sz if sz < 256 else (256 as usize);
      if (!checkBytesSeq(ptrs[i], checkLen, (i * 23 + 9) as u8)) return 130 + i;
    }
    for (let i = 0; i < 16; i += 1) {
      h.free(ptrs[i]);
    }

    h.free(ptrs as usize);
    h.free(sizes as usize);
    return 0;
  }
}

export function test_tlsf_coalesce_and_no_unbounded_growth(): i32 {
  let h = new HeapAllocator();
  unsafe {
    let slots = h.allocate(32 * sizeof(usize)) as usize*;
    if (slots == 0) return 1;

    // Warm up with 32 blocks of 4 KiB each (128 KiB total).
    for (let i = 0; i < 32; i += 1) {
      let p = h.allocate(4096);
      if (p == 0 || (p & 7) != 0) return 2;
      fillBytesSeq(p, 64, i as u8);
      slots[i] = p;
    }
    for (let i = 0; i < 32; i += 1) {
      h.free(slots[i]);
    }

    let pagesAfterWarmup = memory.grow(0);

    // Repeat 20 rounds of allocate + free in alternating FIFO/LIFO/pseudo-random orders.
    for (let round = 0; round < 20; round += 1) {
      for (let i = 0; i < 32; i += 1) {
        let sz = (2048 + ((i * 197 + round * 53) & 2047)) as usize;
        let p = h.allocate(sz);
        if (p == 0 || (p & 7) != 0) return 3;
        fillBytesSeq(p, 32, (round + i) as u8);
        slots[i] = p;
      }
      for (let i = 0; i < 32; i += 1) {
        if (!checkBytesSeq(slots[i], 32, (round + i) as u8)) return 4;
      }
      if ((round % 3) == 0) {
        // LIFO free
        let k = 31;
        while (k >= 0) {
          h.free(slots[k]);
          k -= 1;
        }
      } else if ((round % 3) == 1) {
        // FIFO free
        for (let i = 0; i < 32; i += 1) {
          h.free(slots[i]);
        }
      } else {
        // Strided pseudo-random free (coprime step 13 mod 32)
        let idx = 7;
        for (let i = 0; i < 32; i += 1) {
          h.free(slots[idx]);
          idx = (idx + 13) & 31;
        }
      }
    }

    // Coalescing must allow a single large 120 KiB allocation without growing memory!
    let big = h.allocate(120000);
    if (big == 0 || (big & 7) != 0) return 5;
    let pagesAfterCycles = memory.grow(0);
    if (pagesAfterCycles != pagesAfterWarmup) return 6;

    h.free(big);
    h.free(slots as usize);
    return 0;
  }
}

export function test_tlsf_double_free_safety(): i32 {
  let h = new HeapAllocator();
  let a = h.allocate(64);
  let b = h.allocate(64);
  let c = h.allocate(64);
  if (a == 0 || b == 0 || c == 0) return 1;
  fillBytesSeq(a, 64, 11u8);
  fillBytesSeq(b, 64, 22u8);
  fillBytesSeq(c, 64, 33u8);

  // Double-free middle block; neighbors must stay intact and freelist uncorrupted.
  h.free(b);
  h.free(b);
  if (!checkBytesSeq(a, 64, 11u8)) return 2;
  if (!checkBytesSeq(c, 64, 33u8)) return 3;

  // Two distinct allocations must NOT alias the double-freed block.
  let d = h.allocate(64);
  let e = h.allocate(64);
  if (d == 0 || e == 0 || d == e) return 4;
  fillBytesSeq(d, 64, 44u8);
  fillBytesSeq(e, 64, 55u8);
  if (!checkBytesSeq(d, 64, 44u8)) return 5;
  if (!checkBytesSeq(e, 64, 55u8)) return 6;
  if (!checkBytesSeq(a, 64, 11u8)) return 7;
  if (!checkBytesSeq(c, 64, 33u8)) return 8;

  // Double-free of null is also a safe no-op.
  h.free(0);
  h.free(a);
  h.free(c);
  h.free(d);
  h.free(e);
  return 0;
}

export function test_tlsf_reallocate_shrink_inplace_grow(): i32 {
  let h = new HeapAllocator();
  // reallocate(0, n) behaves like allocate(n).
  let a = h.reallocate(0, 64);
  let b = h.allocate(256);
  let c = h.allocate(64);
  if (a == 0 || b == 0 || c == 0) return 1;
  fillBytesSeq(a, 64, 7u8);
  fillBytesSeq(b, 256, 19u8);
  fillBytesSeq(c, 64, 31u8);

  // Free `b` so `a` can expand in place into `b`!
  h.free(b);
  let expanded = h.reallocate(a, 192);
  if (expanded != a) return 2;
  if (!checkBytesSeq(expanded, 64, 7u8)) return 3;
  if (!checkZero(expanded + 64, 128)) return 4;
  if (!checkBytesSeq(c, 64, 31u8)) return 5;

  // Shrink `expanded` from 192 down to 32; prefix must remain intact and tail returned.
  let shrunk = h.reallocate(expanded, 32);
  if (shrunk != expanded) return 6;
  if (!checkBytesSeq(shrunk, 32, 7u8)) return 7;

  // Out-of-place expansion when blocked by an allocated neighbor.
  let blocker = h.allocate(32);
  if (blocker == 0) return 8;
  fillBytesSeq(blocker, 32, 99u8);
  let moved = h.reallocate(c, 512);
  if (moved == 0 || (moved & 7) != 0) return 9;
  if (!checkBytesSeq(moved, 64, 31u8)) return 10;
  if (!checkBytesSeq(blocker, 32, 99u8)) return 11;
  if (!checkBytesSeq(shrunk, 32, 7u8)) return 12;

  h.free(shrunk);
  h.free(blocker);
  h.free(moved);
  return 0;
}

export function test_static_heap_policy(): i32 {
  let p = Heap.allocate(48);
  if (p == 0 || (p & 7) != 0) return 1;
  if (!checkZero(p, 48)) return 2;
  fillBytesSeq(p, 48, 5u8);

  let q = Heap.reallocate(p, 128);
  if (q == 0 || (q & 7) != 0) return 3;
  if (!checkBytesSeq(q, 48, 5u8)) return 4;
  Heap.deallocate(q);
  Heap.deallocate(0);
  return 0;
}

export function test_slab_allocator(): i32 {
  let s = new SlabAllocator(32, 4);
  if (s.usedCount() != 0 || s.capacity() != 0) return 1;

  // Requests larger than blockSize return 0.
  if (s.allocate(33) != 0) return 2;
  if (s.usedCount() != 0 || s.capacity() != 0) return 3;

  let p0 = s.allocate(16);
  let p1 = s.allocate(32);
  let p2 = s.allocate(32);
  let p3 = s.allocate(32);
  if (p0 == 0 || p1 == 0 || p2 == 0 || p3 == 0) return 4;
  if ((p0 & 7) != 0 || (p1 & 7) != 0 || (p2 & 7) != 0 || (p3 & 7) != 0) return 5;
  if (s.usedCount() != 4 || s.capacity() != 4) return 6;
  if (!checkZero(p0, 32) || !checkZero(p3, 32)) return 7;

  fillBytesSeq(p0, 32, 1u8);
  fillBytesSeq(p1, 32, 2u8);
  fillBytesSeq(p2, 32, 3u8);
  fillBytesSeq(p3, 32, 4u8);

  // Reallocate within blockSize returns same ptr; exceeding returns 0.
  if (s.reallocate(p1, 24) != p1) return 8;
  if (s.reallocate(p1, 64) != 0) return 9;

  // Free p1 and double-free p1; usedCount must drop only once to 3.
  s.free(p1);
  s.free(p1);
  s.free(0);
  if (s.usedCount() != 3 || s.capacity() != 4) return 10;

  // Reallocating should reuse p1 without growing capacity.
  let p1Again = s.allocate(32);
  if (p1Again != p1) return 11;
  if (!checkZero(p1Again, 32)) return 12;
  if (s.usedCount() != 4 || s.capacity() != 4) return 13;

  // Allocating a 5th live block grows capacity by blocksPerSlab (4 -> 8).
  let p4 = s.allocate(32);
  if (p4 == 0 || (p4 & 7) != 0) return 14;
  if (s.usedCount() != 5 || s.capacity() != 8) return 15;

  // Earlier live blocks must remain intact.
  if (!checkBytesSeq(p0, 32, 1u8)) return 16;
  if (!checkBytesSeq(p2, 32, 3u8)) return 17;
  if (!checkBytesSeq(p3, 32, 4u8)) return 18;

  s.free(p0);
  s.free(p1Again);
  s.free(p2);
  s.free(p3);
  s.free(p4);
  if (s.usedCount() != 0 || s.capacity() != 8) return 19;
  return 0;
}

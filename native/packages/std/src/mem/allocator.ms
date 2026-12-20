// SPDX-License-Identifier: AGPL-3.0-or-later
// Allocator interface plus arena-, scratch-, and counting-backed implementations.
// The TLSF `HeapAllocator implements Allocator` lives in `@modelscript/std/mem/heap`
// (and is re-exported from `@modelscript/std/mem`).
import { alloc as arenaAlloc, scratchAlloc } from "@modelscript/std/mem/arena";

export interface Allocator {
  allocate(bytes: usize): usize;
  free(ptr: usize): void;
}

// Bump allocation from the persistent arena; individual frees are no-ops (reset via `arenaReset`).
export class ArenaAllocator implements Allocator {
  private reserved: i32;

  constructor() {
    this.reserved = 0;
  }

  allocate(bytes: usize): usize {
    return arenaAlloc(bytes);
  }

  free(ptr: usize): void {}
}

// Bump allocation from the thread-local scratch pool; individual frees are no-ops (reset via `scratchReset`).
export class ScratchAllocator implements Allocator {
  private reserved: i32;

  constructor() {
    this.reserved = 0;
  }

  @alloc(ManualScratch)
  allocate(bytes: usize): usize {
    return scratchAlloc(bytes);
  }

  free(ptr: usize): void {}
}

// Delegating allocator wrapper that records allocation/free counts and cumulative bytes requested.
export class CountingAllocator implements Allocator {
  inner: Allocator;
  allocCount: isize;
  freeCount: isize;
  bytesAllocated: usize;

  constructor(inner: Allocator) {
    this.inner = inner;
    this.allocCount = 0;
    this.freeCount = 0;
    this.bytesAllocated = 0;
  }

  allocate(bytes: usize): usize {
    let ptr = this.inner.allocate(bytes);
    if (ptr != 0) {
      this.allocCount += 1;
      this.bytesAllocated += bytes;
    }
    return ptr;
  }

  free(ptr: usize): void {
    if (ptr != 0) {
      this.freeCount += 1;
      this.inner.free(ptr);
    }
  }
}

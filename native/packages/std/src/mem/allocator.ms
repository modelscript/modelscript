// SPDX-License-Identifier: AGPL-3.0-or-later
// Allocator interface plus the arena-backed implementation.
import { alloc as arenaAlloc } from "@modelscript/std/mem/arena";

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

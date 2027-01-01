// SPDX-License-Identifier: AGPL-3.0-or-later
// Sealed, zero-copy relocatable region handle (`FrozenRegion<T>`).
// Can be moved/shared across threads, OS shared-memory mappings, Web Worker Transferables,
// and baremetal AMP shared-SRAM mailboxes with O(1) transfer cost.
import { Closeable } from "@modelscript/std/core/closeable";
import { Send, Sync } from "@modelscript/std/core/ops";
import { Atomic } from "@modelscript/std/sync/atomic";
import { Heap } from "./heap";

// Stage0 / bootstrap fallback: compilers supporting Track 2C type traits fold
// `comptimeIsRefType<T>()` to a boolean literal in `passes/monomorph.ms` before checking.
function comptimeIsRefType<T>(): bool {
  return false;
}

export class FrozenRegion<T> implements Closeable, Send, Sync {
  private basePtr: usize;
  private lenBytes: usize;
  private refCount: Atomic<i32>;
  private ownsBuffer: bool;
  private active: bool;

  constructor(basePtr: usize, lenBytes: usize, refCount: Atomic<i32>, ownsBuffer: bool) {
    this.basePtr = basePtr;
    this.lenBytes = lenBytes;
    this.refCount = refCount;
    this.ownsBuffer = ownsBuffer;
    this.active = true;
  }

  static fromValue(value: T): FrozenRegion<T> {
    let esz: usize = (sizeof(usize) as usize) if comptimeIsRefType<T>() else (sizeof(T) as usize);
    if (esz < 1) esz = 8;
    let buf = Heap.allocate(esz);
    unsafe {
      (buf as T*)[0] = value;
    }
    return new FrozenRegion<T>(buf, esz, new Atomic<i32>(1), true);
  }

  static fromBytes(ptr: usize, len: usize): FrozenRegion<T> {
    return new FrozenRegion<T>(ptr, len, new Atomic<i32>(1), false);
  }

  get(): T {
    unsafe {
      return (this.basePtr as T*)[0];
    }
  }

  bytePtr(): usize {
    return this.basePtr;
  }

  byteLen(): usize {
    return this.lenBytes;
  }

  isSealed(): bool {
    return true;
  }

  strongCount(): i32 {
    return this.refCount.load();
  }

  cloneHandle(): FrozenRegion<T> {
    this.refCount.fetchAdd(1);
    return new FrozenRegion<T>(this.basePtr, this.lenBytes, this.refCount, this.ownsBuffer);
  }

  close(): void {
    if (!this.active) return;
    this.active = false;
    let prev = this.refCount.fetchSub(1);
    if (this.ownsBuffer && prev <= 1 && this.basePtr != 0) {
      Heap.deallocate(this.basePtr);
      this.basePtr = 0;
      this.lenBytes = 0;
    }
  }
}

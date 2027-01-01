// SPDX-License-Identifier: AGPL-3.0-or-later
// Per-thread storage container (`ThreadLocal<T>`) keyed by `threadId()`.
// Main thread (`tid <= 0`) uses an inline lock-free slot; worker threads (`tid > 0`)
// use a spinlock-guarded open-addressed table backed by the TLSF `Heap`.
import { Closeable } from "@modelscript/std/core/closeable";
import { zeroBytes } from "@modelscript/std/mem/bytes";
import { Heap } from "@modelscript/std/mem/heap";

const TLS_INITIAL_CAP: i32 = 16;
const TLS_SPIN_BACKOFF_MAX: i32 = 64;

// Stage0 / bootstrap fallback: compilers supporting Track 2C type traits fold
// `comptimeIsRefType<T>()` to a boolean literal in `passes/monomorph.ms` before checking.
function comptimeIsRefType<T>(): bool {
  return false;
}

function tlsHashTid(tid: i32, mask: i32): i32 {
  let x = (tid as u32) * 2654435761u32;
  return (x & (mask as u32)) as i32;
}

export class ThreadLocal<T> implements Closeable {
  private defaultValue: T;
  private mainValue: T;
  private tids: i32*;
  private values: T*;
  private cap: i32;
  private count: i32;
  private lock: i32;

  constructor(initial: T) {
    this.defaultValue = initial;
    this.mainValue = initial;
    this.tids = 0 as i32*;
    this.values = 0 as T*;
    this.cap = 0;
    this.count = 0;
    atomicStore(&this.lock, 0, 0);
  }

  private acquire(): void {
    if (atomicCas(&this.lock, 0, 1, 0) == 0) return;
    let backoff: i32 = 1;
    while (atomicCas(&this.lock, 0, 1, 0) != 0) {
      let i: i32 = 0;
      while (i < backoff && atomicLoad(&this.lock, 0) != 0) {
        i += 1;
      }
      if (backoff < TLS_SPIN_BACKOFF_MAX) {
        backoff = backoff << 1;
      } else {
        threadYield();
      }
    }
  }

  private release(): void {
    atomicStore(&this.lock, 0, 0);
  }

  private growLocked(): bool {
    let oldCap = this.cap;
    let newCap = (oldCap << 1) if oldCap > 0 else TLS_INITIAL_CAP;
    if (newCap <= oldCap) return false;
    let esz: usize = (sizeof(usize) as usize) if comptimeIsRefType<T>() else (sizeof(T) as usize);
    if (esz == 0) esz = sizeof(usize) as usize;
    let tidBytes = (newCap as usize) * (4 as usize);
    let valBytes = (newCap as usize) * esz;
    if (valBytes / esz != (newCap as usize)) return false;
    let newTidsRaw = Heap.allocate(tidBytes);
    if (newTidsRaw == 0) return false;
    let newValsRaw = Heap.allocate(valBytes);
    if (newValsRaw == 0) {
      Heap.deallocate(newTidsRaw);
      return false;
    }
    zeroBytes(newTidsRaw, tidBytes);
    zeroBytes(newValsRaw, valBytes);

    let newTids: i32* = 0 as i32*;
    let newVals: T* = 0 as T*;
    unsafe {
      newTids = newTidsRaw as i32*;
      newVals = newValsRaw as T*;
    }
    let oldTids = this.tids;
    let oldVals = this.values;
    let mask = newCap - 1;
    if (oldCap > 0 && (oldTids as usize) != 0 && (oldVals as usize) != 0) {
      unsafe {
        for (let i: i32 = 0; i < oldCap; i += 1) {
          let tid = oldTids[i];
          if (tid > 0) {
            let idx = tlsHashTid(tid, mask);
            while (newTids[idx] != 0) {
              idx = (idx + 1) & mask;
            }
            newTids[idx] = tid;
            newVals[idx] = oldVals[i];
          }
        }
      }
      Heap.deallocate(oldTids as usize);
      Heap.deallocate(oldVals as usize);
    }
    this.tids = newTids;
    this.values = newVals;
    this.cap = newCap;
    return true;
  }

  get(): T {
    let tid = threadId();
    if (tid <= 0) {
      return this.mainValue;
    }
    this.acquire();
    if (this.cap > 0 && (this.tids as usize) != 0 && (this.values as usize) != 0) {
      let mask = this.cap - 1;
      let idx = tlsHashTid(tid, mask);
      let probes: i32 = 0;
      unsafe {
        while (probes < this.cap) {
          let cur = this.tids[idx];
          if (cur == tid) {
            let val = this.values[idx];
            this.release();
            return val;
          }
          if (cur == 0) break;
          idx = (idx + 1) & mask;
          probes += 1;
        }
      }
    }
    let fallback = this.defaultValue;
    this.release();
    return fallback;
  }

  set(val: T): void {
    let tid = threadId();
    if (tid <= 0) {
      this.mainValue = val;
      return;
    }
    this.acquire();
    if (this.cap > 0 && (this.tids as usize) != 0 && (this.values as usize) != 0) {
      let mask = this.cap - 1;
      let idx = tlsHashTid(tid, mask);
      let probes: i32 = 0;
      unsafe {
        while (probes < this.cap) {
          let cur = this.tids[idx];
          if (cur == tid) {
            this.values[idx] = val;
            this.release();
            return;
          }
          if (cur == 0) break;
          idx = (idx + 1) & mask;
          probes += 1;
        }
      }
    }
    if ((this.count + 1) * 2 > this.cap) {
      if (!this.growLocked()) {
        this.release();
        return;
      }
    }
    let mask = this.cap - 1;
    let idx = tlsHashTid(tid, mask);
    unsafe {
      while (this.tids[idx] != 0) {
        idx = (idx + 1) & mask;
      }
      this.tids[idx] = tid;
      this.values[idx] = val;
    }
    this.count += 1;
    this.release();
  }

  close(): void {
    this.acquire();
    if ((this.tids as usize) != 0) {
      Heap.deallocate(this.tids as usize);
      this.tids = 0 as i32*;
    }
    if ((this.values as usize) != 0) {
      Heap.deallocate(this.values as usize);
      this.values = 0 as T*;
    }
    this.cap = 0;
    this.count = 0;
    this.release();
  }
}

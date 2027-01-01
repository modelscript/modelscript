// SPDX-License-Identifier: AGPL-3.0-or-later
import { Atomic, AtomicCell, MemoryOrder } from "@modelscript/std/sync/atomic";

struct RingState {
  head: AtomicCell<u32>;
  tail: AtomicCell<u32>;
  value: u32;
}

export function test_atomic_memory_orders(): i32 {
  let r = RingState {
    head: AtomicCell<u32> { val: 0u32 },
    tail: AtomicCell<u32> { val: 0u32 },
    value: 0u32,
  };

  r.value = 42u32;
  r.head.store(1u32, MemoryOrder.Release);
  let h = r.head.load(MemoryOrder.Acquire);
  if (h != 1u32) return 1;

  let prev = r.head.fetchAdd(2u32, MemoryOrder.AcqRel);
  if (prev != 1u32) return 2;
  if (r.head.load(MemoryOrder.Relaxed) != 3u32) return 3;

  let swapped = r.head.compareExchangeWeak(3u32, 7u32, MemoryOrder.AcqRel, MemoryOrder.Relaxed);
  if (!swapped) {
    // Allow spurious failure once in weak CAS
    let ok2 = r.head.compareExchange(3u32, 7u32, MemoryOrder.SeqCst, MemoryOrder.Acquire);
    if (!ok2) return 4;
  }
  if (r.head.loadSeqCst() != 7u32) return 5;

  let a = new Atomic<i32>(10);
  a.storeOrder(20, MemoryOrder.Release);
  if (a.loadOrder(MemoryOrder.Acquire) != 20) return 6;
  let casOk = a.compareExchangeWeak(20, 30, MemoryOrder.AcqRel, MemoryOrder.Relaxed);
  if (!casOk && !a.compareExchangeOrder(20, 30, MemoryOrder.SeqCst)) return 7;
  if (a.load() != 30) return 8;

  return 0;
}

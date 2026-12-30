// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --check-threads --shared-memory
// Verifies thread slot and shadow-stack recycling beyond the 64-worker pool cap.
import { arenaInit } from "@modelscript/std/mem/arena";
import { Atomic } from "@modelscript/std/sync";

function recycleWorker(arg: usize): void {
  unsafe {
    let counter = arg as Atomic<i32>;
    counter.fetchAdd(1);
  }
}

export function test_thread_slot_recycle_80(): i32 {
  arenaInit(16);
  let counter = new Atomic<i32>(0);
  for (let i = 0; i < 80; i += 1) {
    let tid = threadSpawn(recycleWorker, 0, counter);
    if (tid <= 0) return 100 + i;
    if (threadJoin(tid) != 0) return 200 + i;
  }
  if (counter.load() != 80) return 1;
  return 0;
}

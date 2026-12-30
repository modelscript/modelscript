// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --check-threads --shared-memory
// Verifies concurrent PAL clock reads and stdout writes across 4 threads using shadow-stack scratch.
import { arenaInit } from "@modelscript/std/mem/arena";
import { Atomic } from "@modelscript/std/sync";
import { monotonicNowNs } from "@modelscript/std/sys/time";
import { print } from "@modelscript/std/io/print";

class PalIoState {
  nonMonotonic: Atomic<i32>;
  completed: Atomic<i32>;

  constructor() {
    this.nonMonotonic = new Atomic<i32>(0);
    this.completed = new Atomic<i32>(0);
  }
}

function palIoWorker(arg: usize): void {
  unsafe {
    let st = arg as PalIoState;
    let prev = monotonicNowNs();
    for (let i = 0; i < 32; i += 1) {
      let cur = monotonicNowNs();
      if (cur < prev) {
        st.nonMonotonic.fetchAdd(1);
      }
      prev = cur;
      print("");
    }
    st.completed.fetchAdd(1);
  }
}

export function test_concurrent_pal_io(): i32 {
  arenaInit(16);
  let st = new PalIoState();
  let t0 = threadSpawn(palIoWorker, 0, st);
  let t1 = threadSpawn(palIoWorker, 0, st);
  let t2 = threadSpawn(palIoWorker, 0, st);
  let t3 = threadSpawn(palIoWorker, 0, st);
  if (t0 <= 0 || t1 <= 0 || t2 <= 0 || t3 <= 0) return 1;
  if (threadJoin(t0) != 0) return 2;
  if (threadJoin(t1) != 0) return 3;
  if (threadJoin(t2) != 0) return 4;
  if (threadJoin(t3) != 0) return 5;
  if (st.completed.load() != 4) return 6;
  if (st.nonMonotonic.load() != 0) return 7;
  return 0;
}

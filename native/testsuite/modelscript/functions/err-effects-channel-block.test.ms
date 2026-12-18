// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: violates '@interrupt' (isr_safe: transitively blocks)
import { Mutex } from "@modelscript/std/sync/mutex";

class SimpleChan {
  private lock: Mutex;
  val: i32;

  constructor(m: Mutex) {
    this.lock = m;
    this.val = 0;
  }

  send(v: i32): void {
    this.lock.lock();
    this.val = v;
    this.lock.unlock();
  }
}

@interrupt(irq: 3)
function badIsr(ch: SimpleChan): void {
  ch.send(1);
}

export function main(): i32 {
  let m = new Mutex();
  let ch = new SimpleChan(m);
  badIsr(ch);
  return 0;
}

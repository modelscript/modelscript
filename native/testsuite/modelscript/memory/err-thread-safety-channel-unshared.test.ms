// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --check-threads
// expect-error: cannot share mutable class 'Counter' across threads (field 'value' is mutated outside constructor); wrap in Locked<T>, use Atomic<T>, or make immutable
import { arenaInit } from "@modelscript/std/mem/arena";
import { Channel } from "@modelscript/std/sync";

class Counter {
  value: i32;

  constructor() {
    this.value = 0;
  }

  inc(): void {
    this.value += 1;
  }
}

export function main(): i32 {
  arenaInit(16);
  let ch = new Channel<Counter>();
  let c = new Counter();
  let _ = ch.send(c);
  c.inc();
  return c.value;
}

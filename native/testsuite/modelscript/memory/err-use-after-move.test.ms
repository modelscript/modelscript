// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Use of moved value 'h'
import { arenaInit } from "@modelscript/std/mem/arena";

class Handle {
  id: i32;

  constructor(id: i32) {
    this.id = id;
  }
}

export function main(): i32 {
  arenaInit(4);
  let h: own Handle = new Handle(42);
  let h2: own Handle = h;
  return h.id + h2.id;
}

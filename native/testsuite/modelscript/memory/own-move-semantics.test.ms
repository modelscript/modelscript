// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests graduated move-only ownership (`own T`), borrowing via fields/methods,
// RAII ownership transfer across bindings, calls, returns, reinitialization,
// and contextual keyword `own`.
import { arenaInit } from "@modelscript/std/mem/arena";

let gDestroyedCount: i32 = 0;
let gLastDestroyedId: i32 = 0;

class Handle {
  id: i32;

  constructor(id: i32) {
    this.id = id;
  }

  read(): i32 {
    return this.id;
  }

  destructor() {
    gDestroyedCount += 1;
    gLastDestroyedId = this.id;
  }
}

function consume(h: own Handle): i32 {
  return h.read();
}

function passthrough(h: own Handle): own Handle {
  return h;
}

export function test_own_move_and_raii(): i32 {
  arenaInit(4);
  gDestroyedCount = 0;
  gLastDestroyedId = 0;

  // 1. Contextual keyword `own` remains usable as an ordinary identifier
  let own = 7;
  if (own != 7) return 1;

  // 2. Borrow via field/method, then move into `h2` -> destructor runs exactly once
  {
    let h: own Handle = new Handle(42);
    if (h.id != 42) return 2;
    if (h.read() != 42) return 3;
    let h2: own Handle = h;
    if (gDestroyedCount != 0) return 4;
    if (h2.id != 42) return 5;
  }
  if (gDestroyedCount != 1) return 6;
  if (gLastDestroyedId != 42) return 7;

  // 3. Passing `own Handle` to `consume` destroys it inside `consume`, NOT in caller
  gDestroyedCount = 0;
  gLastDestroyedId = 0;
  {
    let h: own Handle = new Handle(55);
    let got = consume(h);
    if (got != 55) return 8;
    if (gDestroyedCount != 1) return 9;
    if (gLastDestroyedId != 55) return 10;
  }
  if (gDestroyedCount != 1) return 11;

  // 4. Re-initializing a moved `own Handle` makes it usable again and destroys the new value
  gDestroyedCount = 0;
  gLastDestroyedId = 0;
  {
    let h: own Handle = new Handle(11);
    let h2: own Handle = h;
    if (h2.id != 11) return 12;
    h = new Handle(99);
    if (h.read() != 99) return 13;
    if (gDestroyedCount != 0) return 14;
  }
  if (gDestroyedCount != 2) return 15;

  // 5. Passthrough return preserves single destruction
  gDestroyedCount = 0;
  gLastDestroyedId = 0;
  {
    let a: own Handle = new Handle(77);
    let b: own Handle = passthrough(a);
    if (gDestroyedCount != 0) return 16;
    if (b.read() != 77) return 17;
  }
  if (gDestroyedCount != 1) return 18;
  if (gLastDestroyedId != 77) return 19;

  return 0;
}

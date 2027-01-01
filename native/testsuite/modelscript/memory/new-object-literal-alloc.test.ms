// SPDX-License-Identifier: AGPL-3.0-or-later
// Verifies class object literals (`new Type { ... }`,
// `@alloc(Stack|Heap) let x = new Type { ... }`) with `@closes` cleanup and zero boilerplate constructors.
import { Heap } from "@modelscript/std/mem/heap";

let gClosedSum: i32 = 0;

class Packet {
  id: i32;
  len: i32;

  @closes
  release(): void {
    gClosedSum += this.id;
  }
}

function makeStackPacket(id: i32, len: i32): i32 {
  @alloc(Stack) let p = new Packet { id: id, len: len };
  return p.id + p.len;
}

function makeHeapPacket(id: i32, len: i32): i32 {
  @alloc(Heap) let p = new Packet { id: id, len: len };
  return p.id * 2 + p.len;
}

export function test_new_object_literal_alloc(): i32 {
  gClosedSum = 0;

  // 1. Default `new Type { ... }` with no constructor + automatic `@closes` RAII
  {
    let p = new Packet { id: 10, len: 64 };
    if (p.id != 10 || p.len != 64) return 1;
  }
  if (gClosedSum != 10) return 2;

  // 2. Scoped `new Type { ... }` automatically invokes `@closes` on exit
  {
    let hp = new Packet { id: 20, len: 128 };
    if (hp.id != 20 || hp.len != 128) return 3;
  }
  if (gClosedSum != 30) return 4;

  // 3. `@alloc(Stack)` on `new Type { ... }`
  if (makeStackPacket(30, 5) != 35) return 5;
  if (gClosedSum != 60) return 6;

  // 4. `@alloc(Heap)` RAII on `new Type { ... }`
  if (makeHeapPacket(40, 7) != 87) return 7;
  if (gClosedSum != 100) return 8;

  return 0;
}

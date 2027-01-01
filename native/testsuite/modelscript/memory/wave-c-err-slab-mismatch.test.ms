// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: cannot free pointer allocated from pool
import { Slab } from "@modelscript/std/mem/slab";

struct Packet {
  id: i32;
  len: i32;
}

export function test_slab_mismatch(): i32 {
  let slabA = new Slab<Packet>(4);
  let slabB = new Slab<Packet>(4);
  let p = slabA.allocRaw();
  slabB.freeRaw(p);
  return 0;
}

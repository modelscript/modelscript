// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --check-bounds
import { arenaInit } from "@modelscript/std/mem/arena";
import { Deque } from "@modelscript/std/coll/deque";
import { Vector } from "@modelscript/std/coll/vector";

export function test_bounds_check_deque_and_vector(): i32 {
  arenaInit(16);

  let d = new Deque<i32>(4);
  for (let i = 0; i < 12; i += 1) d.pushBack(i * 10);
  // Pop from front so `d.head` != 0 (previously would look like a small `len` if offset 4 wasn't checked!)
  for (let i = 0; i < 5; i += 1) d.popFront();
  if (d.get(0) != 50) return 1;
  if (d.get(6) != 110) return 2;

  let v = new Vector<i32>(4);
  v.push(11);
  v.push(22);
  v.push(33);
  if (v[0] + v[1] + v[2] != 66) return 3;
  return 0;
}

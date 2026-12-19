// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-arg default constructors for Vector<T> and HashMap<K, V>.
import { arenaInit } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { HashSet } from "@modelscript/std/coll/hash-set";
import { Deque } from "@modelscript/std/coll/deque";
import { String } from "@modelscript/std/text";

export function test_zero_arg_collections(): i32 {
  arenaInit(4);
  let v = new Vector<i32>();
  v.push(10);
  v.push(20);
  if (v.len != 2 || v[0] != 10 || v[1] != 20) return 1;

  let m = new HashMap<String, i32>();
  m.put("a", 7);
  if (m.len != 1 || m.getOr("a", -1) != 7) return 2;

  let hs = new HashSet<i32>();
  hs.add(42);
  if (!hs.contains(42)) return 3;

  let dq = new Deque<i32>();
  dq.pushBack(9);
  if (dq.len != 1 || dq.popFront() != 9) return 4;
  return 0;
}

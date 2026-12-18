// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "@modelscript/std/mem/arena";
class Counter {
  total: i32;
  add(v: i32): i32 { this.total += v; return this.total; }
}
export function test_class_reference(): i32 {
  let a = Counter { total: 1 };
  let b = a;
  b.add(4);
  if (a.total != 5) return 1;
  return 0;
}

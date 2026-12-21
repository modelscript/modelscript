// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 8: Stdlib `@resource`/`@closes` (`Box<T>`) and `require`/`ensure` contracts (`Deque`, `stats`).
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { HeapAllocator } from "@modelscript/std/mem/heap";
import { Box } from "@modelscript/std/mem/box";
import { Deque } from "@modelscript/std/coll/deque";
import { normL2F64, stddevF64, varianceF64 } from "@modelscript/std/math/stats";

function requireNonNegF64(v: f64): f64 {
  require v >= 0.0;
  return v;
}

@verified
function checkedStats(data: f64*, n: isize): f64 {
  let v = varianceF64(data, n);
  let s = stddevF64(data, n);
  let l = normL2F64(data, n);
  return requireNonNegF64(v) + requireNonNegF64(s) + requireNonNegF64(l);
}

function readBoxAutoDrop(heap: HeapAllocator, val: i32): i32 {
  using b = new Box<i32>(heap, val);
  return b.get();
}

function readBoxExplicitDrop(heap: HeapAllocator, val: i32): i32 {
  using b = new Box<i32>(heap, val);
  let v = b.get();
  b.drop();
  return v;
}

export function test_stdlib_contracts_and_resources(): i32 {
  arenaInit(16);
  let heap = new HeapAllocator();
  if (readBoxAutoDrop(heap, 42) != 42) return 1;
  if (readBoxExplicitDrop(heap, 99) != 99) return 2;

  let dq = new Deque<i32>(8);
  dq.pushBack(10);
  dq.pushBack(20);
  if (dq.get(0) != 10) return 3;
  if (dq.get(1) != 20) return 4;

  unsafe {
    let arr = alloc((3 * 8) as usize) as f64*;
    arr[0] = 3.0;
    arr[1] = 4.0;
    arr[2] = 0.0;
    let total = checkedStats(arr, 3);
    if (total <= 0.0) return 5;
  }
  return 0;
}

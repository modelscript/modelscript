// SPDX-License-Identifier: AGPL-3.0-or-later
import { Iterator } from "@modelscript/std/core/iter";
import { HashSet } from "@modelscript/std/coll/hash-set";

struct DelayI32 {
  remaining: i32;
  __result: i32;

  poll(): bool {
    if (this.remaining > 0) {
      this.remaining -= 1;
      return false;
    }
    return true;
  }
}

async function delayed(v: i32): i32 {
  let r = await DelayI32 { remaining: 1, __result: v };
  return r;
}

class CustomIter implements Iterator<i32> {
  cur: i32;
  end: i32;

  constructor(start: i32, end: i32) {
    this.cur = start;
    this.end = end;
  }

  next(): i32? {
    if (this.cur >= this.end) return null;
    let v = this.cur;
    this.cur += 1;
    return v;
  }
}

async function sumCustomIter(start: i32, end: i32): i32 {
  let it = new CustomIter(start, end);
  let sum = 0;
  for (let x in it) {
    let v = await delayed(x * 10);
    sum += v;
  }
  return sum;
}

async function sumHashSet(hs: HashSet<i32>): i32 {
  let sum = 0;
  for (let k in hs) {
    let v = await delayed(k);
    sum += v;
  }
  return sum;
}

export function test_async_for_in_iterable(): i32 {
  let f1 = sumCustomIter(1, 5);
  let r1 = f1.blockOn();
  if (r1 != 100) return 1; // (1 + 2 + 3 + 4) * 10 = 100

  let hs = new HashSet<i32>(8);
  hs.add(3);
  hs.add(7);
  hs.add(11);
  let f2 = sumHashSet(hs);
  let r2 = f2.blockOn();
  if (r2 != 21) return 2; // 3 + 7 + 11 = 21

  return 0;
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Track S8B: interface call_indirect vtables (zero heap allocation for vtables)
// and small 2x i32 value-struct multi-value returns.

interface Acc {
  tag(): i32;
  add(delta: i32): i32;
  reset(val: i32): void;
  addWide(delta: i64): i64;
}

class LinearAcc implements Acc {
  v: i32;
  tag(): i32 { return 10; }
  add(delta: i32): i32 {
    this.v += delta;
    return this.v;
  }
  reset(val: i32): void {
    this.v = val;
  }
  addWide(delta: i64): i64 {
    return (this.v as i64) + delta;
  }
}

class ScaleAcc implements Acc {
  v: i32;
  factor: i32;
  tag(): i32 { return 20; }
  add(delta: i32): i32 {
    this.v += delta * this.factor;
    return this.v;
  }
  reset(val: i32): void {
    this.v = val;
  }
  addWide(delta: i64): i64 {
    return ((this.v * this.factor) as i64) + delta;
  }
}

struct BoxedAcc implements Acc {
  v: i32;
  tag(): i32 { return 30; }
  add(delta: i32): i32 {
    this.v += delta;
    return this.v;
  }
  reset(val: i32): void {
    this.v = val;
  }
  addWide(delta: i64): i64 {
    return (this.v as i64) + delta;
  }
}

function runAcc(a: Acc, d: i32): i32 {
  if (a.tag() == 0) return -1;
  a.reset(10);
  return a.add(d) + a.tag();
}

export function test_vtable_multi_slot_dispatch(): i32 {
  let lin = LinearAcc { v: 0 };
  let scl = ScaleAcc { v: 0, factor: 3 };
  let bx = BoxedAcc { v: 99 };

  if (runAcc(lin, 5) != 25) return 1;      // (10 + 5) + 10
  if (runAcc(scl, 5) != 45) return 2;      // (10 + 15) + 20
  if (runAcc(bx, 7) != 47) return 3;       // (10 + 7) + 30
  if (bx.v != 99) return 4;                // value struct was boxed

  let iface: Acc = lin;
  if (iface.addWide(10000000000i64) != 10000000015i64) return 5;
  iface = scl;
  if (iface.addWide(100i64) != 175i64) return 6;
  return 0;
}

function makeBoxedAcc(init: i32): Acc {
  let b = BoxedAcc { v: init };
  return b;
}

function clobberStack(): i32 {
  let p = BoxedAcc { v: 11111 };
  let q = BoxedAcc { v: 22222 };
  let r = BoxedAcc { v: 33333 };
  return p.v + q.v + r.v;
}

export function test_vtable_boxed_value_survives_unwind(): i32 {
  let a = makeBoxedAcc(40);
  if (clobberStack() != 66666) return 1;
  if (a.add(2) != 42) return 2;
  if (clobberStack() != 66666) return 3;
  if (a.tag() != 30) return 4;
  if (a.add(8) != 50) return 5;
  return 0;
}

// Small 2x i32 value struct eligible for internal Wasm multi-value `(result i32 i32)` return.
struct Pair {
  x: i32;
  y: i32;
}

function makePair(a: i32, b: i32): Pair {
  return Pair { x: a, y: b };
}

function forwardPair(a: i32, b: i32): Pair {
  return makePair(a + 1, b + 2);
}

function addPairs(p: Pair, q: Pair): Pair {
  return Pair { x: p.x + q.x, y: p.y + q.y };
}

function stepPair(n: i32, acc: Pair): Pair {
  if (n <= 0) return acc;
  return stepPair(n - 1, Pair { x: acc.x + 1, y: acc.y + 2 });
}

export function test_multival_pair_return(): i32 {
  // Direct field-read fast path (zero stack allocation)
  if (makePair(3, 4).x != 3) return 1;
  if (makePair(3, 4).y != 4) return 2;

  // Tail-forwarded return
  let fp = forwardPair(10, 20);
  if (fp.x != 11 || fp.y != 22) return 3;

  // Nested calls
  let sum = addPairs(makePair(1, 2), makePair(5, 6));
  if (sum.x != 6 || sum.y != 8) return 4;

  // Loop / repeated multi-value calls without shadow-stack leak
  let acc = Pair { x: 0, y: 0 };
  for (let i = 0; i < 200; i += 1) {
    acc = addPairs(acc, makePair(1, 3));
  }
  if (acc.x != 200 || acc.y != 600) return 5;

  // Recursive multi-value return
  let rec = stepPair(50, Pair { x: 0, y: 0 });
  if (rec.x != 50 || rec.y != 100) return 6;
  return 0;
}

// Verify debug-mode local variable names and multi-value helper coexist cleanly.
export function test_interface_and_pair_combined(): i32 {
  let lin = LinearAcc { v: 0 };
  let a: Acc = lin;
  let p = makePair(a.tag(), a.add(7));
  if (p.x != 10 || p.y != 7) return 1;
  let b: Acc = ScaleAcc { v: 1, factor: 4 };
  let q = forwardPair(b.add(2), b.tag());
  if (q.x != 10 || q.y != 22) return 2;
  return 0;
}

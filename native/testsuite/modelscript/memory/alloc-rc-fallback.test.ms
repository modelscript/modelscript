// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --alloc-fallback=rc --explain-alloc
// expect-stderr: -> Rc [
// expect-stderr: -> Stack [non-escaping local]
// M3: Tests `--alloc-fallback=rc` (Perceus-style elided refcounting): Tier-4 escaping allocations use `rcAlloc`,
// while non-escaping locals stay on Stack with zero RC traffic, and `@alloc(NoRetain)` calls elide retain/release.
import { arenaInit } from "@modelscript/std/mem/arena";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { Vector } from "@modelscript/std/coll/vector";
import { rcRetain, rcRelease, rcStrongCount } from "@modelscript/std/mem/rc";

class SharedNode {
  x: i32;
  y: i32;

  constructor(x: i32, y: i32) {
    this.x = x;
    this.y = y;
  }
}

let gShared: SharedNode? = null;

@alloc(NoRetain)
function sumNode(n: SharedNode): i32 {
  return n.x + n.y;
}

export function test_rc_fallback_and_elision(): i32 {
  arenaInit(4);
  // Non-escaping local stays on Stack (no RC overhead)
  let local = new SharedNode(10, 20);
  if (sumNode(local) != 30) return 1;

  // Escaping allocation under `--alloc-fallback=rc` uses `rcAlloc` (strongCount == 1)
  let shared = new SharedNode(3, 4);
  gShared = shared;
  if (rcStrongCount(shared as usize) != 1) return 2;
  // Borrowed call to `@alloc(NoRetain)` elides retain/release (count remains 1)
  if (sumNode(shared) != 7) return 3;
  if (rcStrongCount(shared as usize) != 1) return 4;

  // Explicit retain/release lifecycle
  rcRetain(shared as usize);
  if (rcStrongCount(shared as usize) != 2) return 5;
  rcRelease(shared as usize);
  if (rcStrongCount(shared as usize) != 1) return 6;
  gShared = null;
  rcRelease(shared as usize);
  return 0;
}

export function test_rc_auto_container_ownership(): i32 {
  arenaInit(4);
  let a = new SharedNode(1, 2);
  let b = new SharedNode(3, 4);
  gShared = a;
  // No explicit ownRcValues()/ownRcElems() calls — compiler auto-enables them under `--alloc-fallback=rc`!
  {
    let m = new HashMap<i32, SharedNode>(4);
    m.put(1, a);
    if (rcStrongCount(a as usize) != 2) return 10;
    m.put(1, b);
    if (rcStrongCount(a as usize) != 1) return 11;
    if (rcStrongCount(b as usize) != 2) return 12;
  }
  // HashMap destructor released b (2 -> 1)
  if (rcStrongCount(b as usize) != 1) return 13;

  {
    let v = new Vector<SharedNode>(4);
    v.push(a);
    if (rcStrongCount(a as usize) != 2) return 14;
    v.set(0, b);
    if (rcStrongCount(a as usize) != 1) return 15;
    if (rcStrongCount(b as usize) != 2) return 16;
  }
  // Vector destructor released b (2 -> 1)
  if (rcStrongCount(b as usize) != 1) return 17;
  gShared = null;
  rcRelease(a as usize);
  rcRelease(b as usize);
  return 0;
}

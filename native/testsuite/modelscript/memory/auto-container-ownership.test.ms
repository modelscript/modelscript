// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase E2: Auto-wired container ownership (`ownRcElems()` / `ownRcValues()`) under default `--alloc-fallback=arena`
// whenever the element/value type is a class with `destructor()` (which auto-promotes to RC on escape).
// No `--alloc-fallback=rc` flag and no manual `.ownRcElems()` / `.ownRcValues()` calls!
import { arenaInit } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { rcRelease, rcStrongCount } from "@modelscript/std/mem/rc";

let gDtorCount: i32 = 0;
let gLastDtorId: i32 = 0;

class Resource {
  id: i32;

  constructor(id: i32) {
    this.id = id;
  }

  destructor() {
    gDtorCount += 1;
    gLastDtorId = this.id;
  }
}

export function test_auto_vector_rc_ownership(): i32 {
  arenaInit(4);
  gDtorCount = 0;
  gLastDtorId = 0;

  let r1 = new Resource(101);
  let r2 = new Resource(102);
  let r3 = new Resource(103);
  if (rcStrongCount(r1 as usize) != 1) return 1;
  if (rcStrongCount(r2 as usize) != 1) return 2;
  if (rcStrongCount(r3 as usize) != 1) return 3;

  {
    let v = new Vector<Resource>(4);
    v.push(r1);
    v.push(r2);
    if (rcStrongCount(r1 as usize) != 2) return 4;
    if (rcStrongCount(r2 as usize) != 2) return 5;

    // Overwrite index 0 (r1 -> r3): releases r1 (2 -> 1) and retains r3 (1 -> 2)
    v.set(0, r3);
    if (rcStrongCount(r1 as usize) != 1) return 6;
    if (rcStrongCount(r3 as usize) != 2) return 7;
    if (gDtorCount != 0) return 8;

    // Pop index 1 (r2): transfers container ref to caller; releasing popped ref drops r2 (2 -> 1)
    let popped = v.pop();
    if (popped.isNone()) return 9;
    if (popped.unwrap().id != 102) return 10;
    rcRelease(popped.unwrap() as usize);
    if (rcStrongCount(r2 as usize) != 1) return 11;
    if (gDtorCount != 0) return 12;
  }
  // Vector scope-exit destructor released r3 (2 -> 1) without double-destroying
  if (rcStrongCount(r3 as usize) != 1) return 13;
  if (gDtorCount != 0) return 14;

  // Dropping creator refs invokes Resource.destructor() exactly once per Resource
  rcRelease(r1 as usize);
  if (gDtorCount != 1 || gLastDtorId != 101) return 15;
  rcRelease(r2 as usize);
  if (gDtorCount != 2 || gLastDtorId != 102) return 16;
  rcRelease(r3 as usize);
  if (gDtorCount != 3 || gLastDtorId != 103) return 17;

  return 0;
}

export function test_auto_hashmap_rc_ownership(): i32 {
  arenaInit(4);
  gDtorCount = 0;
  gLastDtorId = 0;

  let a = new Resource(201);
  let b = new Resource(202);
  let c = new Resource(203);
  if (rcStrongCount(a as usize) != 1) return 20;
  if (rcStrongCount(b as usize) != 1) return 21;
  if (rcStrongCount(c as usize) != 1) return 22;

  {
    let m = new HashMap<i32, Resource>(4);
    m.put(1, a);
    m.put(2, b);
    if (rcStrongCount(a as usize) != 2) return 23;
    if (rcStrongCount(b as usize) != 2) return 24;

    // Drop creator ref to `a`: HashMap still holds the last strong ref (strongCount == 1)
    rcRelease(a as usize);
    if (rcStrongCount(a as usize) != 1) return 25;
    if (gDtorCount != 0) return 26;

    // Overwriting key 1 with `c` evicts `a`, dropping strongCount 1 -> 0 and running `Resource.destructor()` once!
    m.put(1, c);
    if (gDtorCount != 1 || gLastDtorId != 201) return 27;
    if (rcStrongCount(c as usize) != 2) return 28;

    // Drop creator ref to `b` and `c` so HashMap is sole owner
    rcRelease(b as usize);
    rcRelease(c as usize);
    if (rcStrongCount(b as usize) != 1) return 29;
    if (rcStrongCount(c as usize) != 1) return 30;
    if (gDtorCount != 1) return 31;

    // Removing key 2 destroys `b` immediately
    if (!m.remove(2)) return 32;
    if (gDtorCount != 2 || gLastDtorId != 202) return 33;
  }
  // HashMap scope-exit destructor destroys remaining entry `c` exactly once
  if (gDtorCount != 3 || gLastDtorId != 203) return 34;

  return 0;
}

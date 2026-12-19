// SPDX-License-Identifier: AGPL-3.0-or-later
// Track S5-Alloc: Verifies automatic RC write barriers on global/field stores,
// auto-container RC + escaping local ownership (zero leak), RC factory ownership,
// and RC-owned local reassignment retain without double-free.
import { arenaInit } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import { rcStrongCount } from "@modelscript/std/mem/rc";

let gDtorCount: i32 = 0;
let gLastDtorId: i32 = 0;

class Handle {
  id: i32;

  constructor(id: i32) {
    this.id = id;
  }

  @closes
  close(): void {
    gDtorCount += 1;
    gLastDtorId = this.id;
  }
}

class Holder {
  item: Handle?;

  constructor() {
    this.item = null;
  }
}

let gHandle: Handle? = null;

function makeRcHandle(id: i32): Handle {
  let h = new Handle(id);
  return h;
}

export function test_rc_global_write_barrier(): i32 {
  arenaInit(4);
  gDtorCount = 0;
  gLastDtorId = 0;
  gHandle = null;

  {
    let h = new Handle(10);
    gHandle = h;
    // Local `h` + global `gHandle` both hold strong refs (rc == 2)
    if (rcStrongCount(h as usize) != 2) return 1;
  }
  // Local `h` exited scope -> rc dropped 2 -> 1; global still keeps it alive
  if (gDtorCount != 0) return 2;
  let held = gHandle;
  if (held == null) return 3;
  if (held.id != 10) return 4;
  if (rcStrongCount(held as usize) != 1) return 5;

  // Overwriting `gHandle = null` releases last ref (1 -> 0) and runs destructor once
  gHandle = null;
  if (gDtorCount != 1) return 6;
  if (gLastDtorId != 10) return 7;
  return 0;
}

export function test_rc_field_write_barrier(): i32 {
  arenaInit(4);
  gDtorCount = 0;
  gLastDtorId = 0;

  let box = new Holder();
  {
    let h1 = new Handle(21);
    let h2 = new Handle(22);
    box.item = h1;
    if (rcStrongCount(h1 as usize) != 2) return 10;
    // Overwriting field releases h1 (2 -> 1) and retains h2 (1 -> 2)
    box.item = h2;
    if (rcStrongCount(h1 as usize) != 1) return 11;
    if (rcStrongCount(h2 as usize) != 2) return 12;
  }
  // h1 was destroyed on inner block exit; h2 is kept alive by `box.item` (rc == 1)
  if (gDtorCount != 1) return 13;
  if (gLastDtorId != 21) return 14;
  let cur = box.item;
  if (cur == null || cur.id != 22) return 15;
  if (rcStrongCount(cur as usize) != 1) return 16;

  // Clearing field destroys h2
  box.item = null;
  if (gDtorCount != 2) return 17;
  if (gLastDtorId != 22) return 18;
  return 0;
}

export function test_rc_vector_escaping_local_no_leak(): i32 {
  arenaInit(4);
  gDtorCount = 0;
  gLastDtorId = 0;

  {
    let v = new Vector<Handle>(4);
    let h = new Handle(33);
    v.push(h);
    if (rcStrongCount(h as usize) != 2) return 20;
    if (gDtorCount != 0) return 21;
  }
  // Both `h` local ref (2 -> 1) and `v` destructor ref (1 -> 0) dropped: destructor ran once!
  if (gDtorCount != 1) return 22;
  if (gLastDtorId != 33) return 23;
  return 0;
}

export function test_rc_factory_and_reassignment(): i32 {
  arenaInit(4);
  gDtorCount = 0;
  gLastDtorId = 0;

  // 1. Factory returning RC object cleans up automatically on caller scope exit
  {
    let x = makeRcHandle(44);
    if (x.id != 44) return 30;
    if (rcStrongCount(x as usize) != 1) return 31;
    if (gDtorCount != 0) return 32;
  }
  if (gDtorCount != 1) return 33;
  if (gLastDtorId != 44) return 34;

  // 2. Reassigning an RC-owned local to another RC local retains RHS so scope exit does not double-free
  gDtorCount = 0;
  gLastDtorId = 0;
  {
    let a = makeRcHandle(51);
    let b = makeRcHandle(52);
    a = b; // destroys 51, retains 52 (rc == 2)
    if (gDtorCount != 1) return 35;
    if (gLastDtorId != 51) return 36;
    if (rcStrongCount(b as usize) != 2) return 37;
    // Self-assignment must keep rc balanced
    a = a;
    if (rcStrongCount(b as usize) != 2) return 38;
  }
  // Both `a` and `b` exit scope: 52 drops 2 -> 1 -> 0 and runs destructor once
  if (gDtorCount != 2) return 39;
  if (gLastDtorId != 52) return 40;
  return 0;
}

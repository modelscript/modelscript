// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --alloc-fallback=rc
// Wave 2B: Perceus-style in-place RC reuse on uniquely owned local reassignment.
// Reassigns a `LET_FLAG_RC_OWNED` local 1,000 times and asserts `rcReuseCount() > 0`
// with destructors running cleanly on each reuse and on scope exit.
import { arenaInit } from "@modelscript/std/mem/arena";
import {
  rcResetReuseCount,
  rcReuseCount,
  rcReuseOrAlloc,
  rcStrongCount,
} from "@modelscript/std/mem/rc";
import { assertEqual, assertTrue } from "@modelscript/std/test/assert";

let gDtorRuns: i32 = 0;
let gLastId: i32 = 0;

class Packet {
  id: i32;
  payload: i32;

  constructor(id: i32, payload: i32) {
    this.id = id;
    this.payload = payload;
  }

  @closes
  close(): void {
    gDtorRuns += 1;
    gLastId = this.id;
  }
}

let gOther: Packet? = null;

export function test_rc_perceus_inplace_reuse(): i32 {
  arenaInit(16);
  rcResetReuseCount();
  gDtorRuns = 0;
  gLastId = 0;
  gOther = null;

  let firstAddr: usize = 0;
  {
    let p = new Packet(0, 100);
    // Keep initial object uniquely owned and RC-managed
    if (rcStrongCount(p as usize) != 1) return 1;
    firstAddr = p as usize;
    for (let i = 1; i <= 1000; i += 1) {
      p = new Packet(i, i * 2);
    }
    if (assertEqual(p.id, 1000) != 0) return 2;
    if (assertEqual(p.payload, 2000) != 0) return 3;
    // All 1,000 overwrites reused the same allocation in place!
    if (assertTrue((p as usize) == firstAddr) != 0) return 4;
    if (assertTrue(rcReuseCount() >= 1000) != 0) return 5;
    if (assertEqual(gDtorRuns, 1000) != 0) return 6;
    if (assertEqual(gLastId, 999) != 0) return 7;
  }
  // Scope exit destroys the final Packet (id == 1000)
  if (assertEqual(gDtorRuns, 1001) != 0) return 8;
  if (assertEqual(gLastId, 1000) != 0) return 9;

  // Shared object (strongCount == 2) must NOT be reused in place!
  rcResetReuseCount();
  gDtorRuns = 0;
  {
    let a = new Packet(1, 10);
    gOther = a;
    let sharedAddr = a as usize;
    if (assertEqual(rcStrongCount(sharedAddr), 2) != 0) return 10;
    a = new Packet(2, 20);
    if (assertTrue((a as usize) != sharedAddr) != 0) return 11;
    if (assertEqual(rcReuseCount(), 0) != 0) return 12;
    if (assertEqual(gDtorRuns, 0) != 0) return 13;
    gOther = null;
  }
  if (assertEqual(gDtorRuns, 2) != 0) return 14;
  return 0;
}

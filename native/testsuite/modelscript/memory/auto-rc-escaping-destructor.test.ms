// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --explain-alloc
// expect-stderr: -> Rc (rung 4 TLS acyclic non-atomic RC) [
// expect-stderr: -> Stack [non-escaping local]
// Phase E1B: Auto-RC promotion for escaping classes with `destructor()` even under default `--alloc-fallback=arena`.
// Non-escaping locals stay on Stack with zero RC overhead; escaping instances auto-promote to RC
// and run `destructor()` deterministically when `strongCount` reaches 0.
import { arenaInit } from "@modelscript/std/mem/arena";
import { rcRelease, rcRetain, rcStrongCount } from "@modelscript/std/mem/rc";

let gDtorCount: i32 = 0;
let gLastDtorId: i32 = 0;

class Tracked {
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

let gHeld: Tracked? = null;

function createAndEscape(id: i32): void {
  let t = new Tracked(id);
  gHeld = t;
}

export function test_auto_rc_escaping_destructor(): i32 {
  arenaInit(4);

  // 1. Non-escaping local stays on Stack (zero RC) and destroys on scope exit
  gDtorCount = 0;
  gLastDtorId = 0;
  {
    let local = new Tracked(10);
    if (local.id != 10) return 1;
    if (gDtorCount != 0) return 2;
  }
  if (gDtorCount != 1) return 3;
  if (gLastDtorId != 10) return 4;

  // 2. Escaping class with `destructor()` auto-promotes to RC
  gDtorCount = 0;
  gLastDtorId = 0;
  gHeld = null;
  createAndEscape(42);
  // Not prematurely destroyed on `createAndEscape` exit
  if (gDtorCount != 0) return 5;
  let held = gHeld;
  if (held == null) return 6;
  if (held.id != 42) return 7;
  if (rcStrongCount(held as usize) != 1) return 8;

  // Retaining keeps object alive across first release
  rcRetain(held as usize);
  if (rcStrongCount(held as usize) != 2) return 9;
  rcRelease(held as usize);
  if (rcStrongCount(held as usize) != 1) return 10;
  if (gDtorCount != 0) return 11;

  // Final release drops strongCount to 0 and invokes `Tracked_destructor` once
  gHeld = null;
  rcRelease(held as usize);
  if (gDtorCount != 1) return 12;
  if (gLastDtorId != 42) return 13;

  return 0;
}

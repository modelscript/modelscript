// SPDX-License-Identifier: AGPL-3.0-or-later
// Regression test: attaching RC destructors (and RC ownership flags) to a `let`
// whose declared type is an interface/trait must NOT pass the fat `{ data, vtable }`
// wrapper pointer to `rcSetRawDtor` / `rcRelease`. Instead, `rcSetRawDtor` runs on
// the concrete `rcAlloc`-headed pointer inside a block expression before interface boxing.
import { arenaInit } from "@modelscript/std/mem/arena";
import { rcRelease, rcRetain, rcStrongCount } from "@modelscript/std/mem/rc";

let gDtorCount: i32 = 0;
let gLastDtorId: i32 = 0;

interface Identifiable {
  idValue(): i32;
  rawPtr(): usize;
}

class TrackedImpl implements Identifiable {
  id: i32;

  constructor(id: i32) {
    this.id = id;
  }

  idValue(): i32 {
    return this.id;
  }

  rawPtr(): usize {
    return this as usize;
  }

  @closes
  close(): void {
    gDtorCount += 1;
    gLastDtorId = this.id;
  }
}

let gHeldIface: Identifiable? = null;

function makeEscapingInterface(id: i32): Identifiable {
  let w: Identifiable = new TrackedImpl(id);
  return w;
}

function storeEscapingInterface(id: i32): void {
  let w: Identifiable = new TrackedImpl(id);
  gHeldIface = w;
}

function makeConcreteRc(id: i32): TrackedImpl {
  return new TrackedImpl(id);
}

export function test_rc_interface_dtor_return(): i32 {
  arenaInit(4);
  gDtorCount = 0;
  gLastDtorId = 0;

  let w: Identifiable = makeEscapingInterface(42);
  if (gDtorCount != 0) return 1;
  if (w.idValue() != 42) return 2;

  let p: usize = w.rawPtr();
  if (p == 0) return 3;
  if (rcStrongCount(p) != 1) return 4;

  rcRetain(p);
  if (rcStrongCount(p) != 2) return 5;
  rcRelease(p);
  if (rcStrongCount(p) != 1) return 6;
  if (gDtorCount != 0) return 7;
  if (w.idValue() != 42) return 8;

  rcRelease(p);
  if (gDtorCount != 1) return 9;
  if (gLastDtorId != 42) return 10;
  return 0;
}

export function test_rc_interface_dtor_global(): i32 {
  arenaInit(4);
  gDtorCount = 0;
  gLastDtorId = 0;
  gHeldIface = null;

  storeEscapingInterface(99);
  if (gDtorCount != 0) return 1;

  let held = gHeldIface;
  if (held == null) return 2;
  if (held.idValue() != 99) return 3;

  let p: usize = held.rawPtr();
  if (p == 0) return 4;
  if (rcStrongCount(p) != 1) return 5;

  gHeldIface = null;
  rcRelease(p);
  if (gDtorCount != 1) return 6;
  if (gLastDtorId != 99) return 7;
  return 0;
}

export function test_rc_interface_from_fresh_helper(): i32 {
  arenaInit(4);
  gDtorCount = 0;
  gLastDtorId = 0;
  let p: usize = 0;
  {
    let w: Identifiable = makeConcreteRc(77);
    if (w.idValue() != 77) return 1;
    p = w.rawPtr();
    if (rcStrongCount(p) != 1) return 2;
    if (gDtorCount != 0) return 3;
  }
  // Must not have called rcRelease on the fat wrapper pointer at block exit.
  if (gDtorCount != 0) return 4;
  rcRelease(p);
  if (gDtorCount != 1) return 5;
  if (gLastDtorId != 77) return 6;
  return 0;
}

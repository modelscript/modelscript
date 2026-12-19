// SPDX-License-Identifier: AGPL-3.0-or-later
// Track S5-Alloc: Verifies `LET_FLAG_ESCAPES` soundness for `ESC_CALL` helper escapes,
// non-Heap/non-RC RAII local reassignment cleanup, and inherited `destructor()` lookup.
import { arenaInit } from "@modelscript/std/mem/arena";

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

class SubHandle extends Handle {
  tag: i32;

  constructor(id: i32, tag: i32) {
    super(id);
    this.tag = tag;
  }
}

let gKept: Handle? = null;

function keep(h: Handle): void {
  gKept = h;
}

function createAndKeep(id: i32): void {
  let h = new Handle(id);
  keep(h);
}

export function test_escape_via_helper_does_not_destroy(): i32 {
  arenaInit(4);
  gDtorCount = 0;
  gLastDtorId = 0;
  gKept = null;

  createAndKeep(42);
  // `h` escaped via `keep(h)` (`ESC_CALL`), so it MUST NOT be prematurely destroyed on exit
  if (gDtorCount != 0) return 1;
  let kept = gKept;
  if (kept == null) return 2;
  if (kept.id != 42) return 3;
  return 0;
}

export function test_non_heap_raii_reassignment_and_inherited_dtor(): i32 {
  arenaInit(4);
  gDtorCount = 0;
  gLastDtorId = 0;

  // Non-Heap/non-RC RAII local reassignment destroys old value before overwrite
  {
    let h = new Handle(1);
    if (gDtorCount != 0) return 10;
    h = new Handle(2);
    if (gDtorCount != 1) return 11;
    if (gLastDtorId != 1) return 12;
    if (h.id != 2) return 13;
  }
  if (gDtorCount != 2) return 14;
  if (gLastDtorId != 2) return 15;

  // Inherited `destructor()` on `SubHandle extends Handle` runs on scope exit
  gDtorCount = 0;
  gLastDtorId = 0;
  {
    let sh = new SubHandle(99, 7);
    if (sh.id != 99 || sh.tag != 7) return 16;
    if (gDtorCount != 0) return 17;
  }
  if (gDtorCount != 1) return 18;
  if (gLastDtorId != 99) return 19;
  return 0;
}

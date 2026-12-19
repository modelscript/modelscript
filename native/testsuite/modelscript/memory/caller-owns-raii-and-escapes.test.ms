// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase E1B: Caller-owns RAII semantics and `LET_FLAG_ESCAPES` suppression.
// Verifies:
//   1. Local `new Handle(42)` destroyed once on scope exit.
//   2. Borrowing `pair(h, h)` destroys once (no double-free).
//   3. `while` loop calling `read(h)` destroys once.
//   4. Factory `makeHandle(77)` transfers ownership to caller (destroyed once),
//      while an early-exit branch destroys the local before returning null.
//   5. Escaping `gSaved = h` stamps `LET_FLAG_ESCAPES` and does NOT prematurely
//      destroy `h` on function exit.
import { arenaInit } from "@modelscript/std/mem/arena";

let gDestroyedCount: i32 = 0;
let gLastDestroyedId: i32 = 0;

class Handle {
  id: i32;

  constructor(id: i32) {
    this.id = id;
  }

  read(): i32 {
    return this.id;
  }

  @closes
  close(): void {
    gDestroyedCount += 1;
    gLastDestroyedId = this.id;
  }
}

let gSaved: Handle? = null;

function readHandle(h: Handle): i32 {
  return h.read();
}

function pair(a: Handle, b: Handle): i32 {
  return a.read() + b.read();
}

function makeHandle(id: i32): Handle {
  let h = new Handle(id);
  return h;
}

function maybeMakeHandle(id: i32, fail: bool): Handle? {
  let h = new Handle(id);
  if (fail) return null;
  return h;
}

function saveToGlobal(id: i32): void {
  let h = new Handle(id);
  gSaved = h;
}

export function test_caller_owns_local_and_borrows(): i32 {
  arenaInit(4);

  // 1. Local `new Handle(42)` destroyed once on scope exit
  gDestroyedCount = 0;
  gLastDestroyedId = 0;
  {
    let h = new Handle(42);
    if (h.read() != 42) return 1;
    if (gDestroyedCount != 0) return 2;
  }
  if (gDestroyedCount != 1) return 3;
  if (gLastDestroyedId != 42) return 4;

  // 2. `pair(h, h)` borrows both args; caller destroys `h` once
  gDestroyedCount = 0;
  gLastDestroyedId = 0;
  {
    let h = new Handle(15);
    if (pair(h, h) != 30) return 5;
    if (gDestroyedCount != 0) return 6;
  }
  if (gDestroyedCount != 1) return 7;
  if (gLastDestroyedId != 15) return 8;

  // 3. `while` loop calling `readHandle(h)` destroys once on scope exit
  gDestroyedCount = 0;
  gLastDestroyedId = 0;
  {
    let h = new Handle(7);
    let sum = 0;
    let i = 0;
    while (i < 5) {
      sum += readHandle(h);
      i += 1;
    }
    if (sum != 35) return 9;
    if (gDestroyedCount != 0) return 10;
  }
  if (gDestroyedCount != 1) return 11;
  if (gLastDestroyedId != 7) return 12;

  return 0;
}

export function test_factory_and_escaping_handle(): i32 {
  arenaInit(4);

  // 4a. Factory `makeHandle(77)` transfers ownership to caller and destroys once
  gDestroyedCount = 0;
  gLastDestroyedId = 0;
  {
    let h = makeHandle(77);
    if (h.read() != 77) return 1;
    if (gDestroyedCount != 0) return 2;
  }
  if (gDestroyedCount != 1) return 3;
  if (gLastDestroyedId != 77) return 4;

  // 4b. Early-exit branch in factory destroys local; normal branch transfers ownership
  gDestroyedCount = 0;
  gLastDestroyedId = 0;
  {
    let noneH = maybeMakeHandle(88, true);
    if (noneH != null) return 5;
    if (gDestroyedCount != 1) return 6;
    if (gLastDestroyedId != 88) return 7;
  }
  if (gDestroyedCount != 1) return 8;

  gDestroyedCount = 0;
  gLastDestroyedId = 0;
  {
    let someH = maybeMakeHandle(89, false);
    if (someH == null) return 9;
    if (someH.read() != 89) return 10;
    if (gDestroyedCount != 0) return 11;
  }
  if (gDestroyedCount != 1) return 12;
  if (gLastDestroyedId != 89) return 13;

  // 5. Escaping `gSaved = h` does NOT prematurely destroy `h` on function exit
  gDestroyedCount = 0;
  gLastDestroyedId = 0;
  gSaved = null;
  saveToGlobal(99);
  if (gDestroyedCount != 0) return 14;
  let saved = gSaved;
  if (saved == null) return 15;
  if (saved.read() != 99) return 16;
  gSaved = null;

  return 0;
}

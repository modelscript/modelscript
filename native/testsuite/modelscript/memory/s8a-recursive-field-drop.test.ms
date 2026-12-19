// SPDX-License-Identifier: AGPL-3.0-or-later
// Track S8A: Verifies recursive field `Drop` synthesis and appending in `passes/raii.ms`:
// - Nested class owning droppable fields (no explicit destructor)
// - Class with explicit destructor appending owned field drops after body
// - Multi-level transitive synthesis (Level2 -> Level1 -> Level0)
// - Inline value struct owning droppable value struct fields
// - Borrowed non-RC class parameter NOT prematurely destroyed
// - Explicit manual drop inside destructor NOT double-destroyed
import { arenaInit } from "@modelscript/std/mem/arena";

let gLogCount: i32 = 0;
let gLog0: i32 = 0;
let gLog1: i32 = 0;
let gLog2: i32 = 0;
let gLog3: i32 = 0;

function resetLog(): void {
  gLogCount = 0;
  gLog0 = 0;
  gLog1 = 0;
  gLog2 = 0;
  gLog3 = 0;
}

function logDrop(id: i32): void {
  if (gLogCount == 0) gLog0 = id;
  else if (gLogCount == 1) gLog1 = id;
  else if (gLogCount == 2) gLog2 = id;
  else if (gLogCount == 3) gLog3 = id;
  gLogCount += 1;
}

class Inner {
  id: i32;

  constructor(id: i32) {
    this.id = id;
  }

  @closes
  close(): void {
    logDrop(this.id);
  }
}

class OuterAuto {
  first: Inner;
  second: Inner;

  constructor(a: i32, b: i32) {
    this.first = new Inner(a);
    this.second = new Inner(b);
  }
}

class OuterExplicit {
  id: i32;
  inner: Inner;

  constructor(id: i32, innerId: i32) {
    this.id = id;
    this.inner = new Inner(innerId);
  }

  @closes
  close(): void {
    logDrop(this.id);
  }
}

class OuterManualDrop {
  id: i32;
  inner: Inner;

  constructor(id: i32, innerId: i32) {
    this.id = id;
    this.inner = new Inner(innerId);
  }

  @closes
  close(): void {
    logDrop(this.id);
    this.inner.close();
  }
}

class BorrowView {
  target: Inner;

  constructor(t: Inner) {
    this.target = t;
  }
}

class Level0 {
  id: i32;

  constructor(id: i32) {
    this.id = id;
  }

  @closes
  close(): void {
    logDrop(this.id);
  }
}

class Level1 {
  l0: Level0;

  constructor(id: i32) {
    this.l0 = new Level0(id);
  }
}

class Level2 {
  l1: Level1;

  constructor(id: i32) {
    this.l1 = new Level1(id);
  }
}

struct InnerVal {
  id: i32;

  @closes
  close(): void {
    logDrop(this.id);
  }
}

struct OuterVal {
  a: InnerVal;
  b: InnerVal;
}

export function test_recursive_field_drop_auto_and_order(): i32 {
  arenaInit(4);
  resetLog();

  {
    let o = new OuterAuto(10, 20);
    if (gLogCount != 0) return 1;
    if (o.first.id != 10 || o.second.id != 20) return 2;
  }
  // LIFO (reverse declaration order): `second` (20) then `first` (10), each once.
  if (gLogCount != 2) return 3;
  if (gLog0 != 20 || gLog1 != 10) return 4;
  return 0;
}

export function test_recursive_field_drop_explicit_and_no_double_drop(): i32 {
  arenaInit(4);
  resetLog();

  {
    let o = new OuterExplicit(99, 42);
    if (gLogCount != 0) return 1;
    if (o.id != 99 || o.inner.id != 42) return 2;
  }
  // Explicit destructor body (99) runs first, then appended owned field drop (42).
  if (gLogCount != 2) return 3;
  if (gLog0 != 99 || gLog1 != 42) return 4;

  // Manual drop inside destructor must NOT double-destroy `inner`.
  resetLog();
  {
    let m = new OuterManualDrop(77, 33);
    if (gLogCount != 0) return 5;
    if (m.id != 77 || m.inner.id != 33) return 6;
  }
  if (gLogCount != 2) return 7;
  if (gLog0 != 77 || gLog1 != 33) return 8;
  return 0;
}

export function test_recursive_field_drop_multilevel_and_struct(): i32 {
  arenaInit(4);
  resetLog();

  {
    let top = new Level2(55);
    if (gLogCount != 0) return 1;
    if (top.l1.l0.id != 55) return 2;
  }
  if (gLogCount != 1 || gLog0 != 55) return 3;

  // Inline value struct containing droppable value structs drops in LIFO order.
  resetLog();
  {
    let ov = OuterVal { a: InnerVal { id: 1 }, b: InnerVal { id: 2 } };
    if (gLogCount != 0) return 4;
    if (ov.a.id != 1 || ov.b.id != 2) return 5;
  }
  if (gLogCount != 2) return 6;
  if (gLog0 != 2 || gLog1 != 1) return 7;
  return 0;
}

export function test_borrowed_field_not_prematurely_dropped(): i32 {
  arenaInit(4);
  resetLog();

  let owned = new Inner(88);
  {
    let view = new BorrowView(owned);
    if (view.target.id != 88) return 1;
  }
  // `view` borrowed `owned` via constructor parameter -> must NOT destroy it.
  if (gLogCount != 0) return 2;
  if (owned.id != 88) return 3;
  // Explicit drop still runs cleanly once.
  owned.close();
  if (gLogCount != 1 || gLog0 != 88) return 4;
  return 0;
}

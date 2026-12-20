// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --alloc-fallback=rc
import { arenaInit } from "@modelscript/std/mem/arena";
import { rcRelease } from "@modelscript/std/mem/rc";

let gChildDtor: i32 = 0;
let gErrDtor: i32 = 0;
let gForDtor: i32 = 0;

class MyErr {
  code: i32;

  constructor(code: i32) {
    this.code = code;
  }

  @closes
  close(): void {
    gErrDtor += 1;
    this.code = -999;
  }
}

class Child {
  id: i32;

  constructor(id: i32) {
    this.id = id;
  }

  @closes
  close(): void {
    gChildDtor += 1;
  }
}

class Parent {
  child: Child;

  constructor(c: Child) {
    this.child = c;
  }
}

class LoopRes {
  val: i32;

  constructor(val: i32) {
    this.val = val;
  }

  @closes
  close(): void {
    gForDtor += 1;
  }
}

function throwLocalErr(code: i32): i32 throws MyErr {
  let e = new MyErr(code);
  throw e;
}

function runForExtra(): i32 {
  let sum = 0;
  for (let r = new LoopRes(7); sum < 3; sum += 1) {
    sum += r.val;
  }
  return sum;
}

function runParentRc(): void {
  let c = new Child(42);
  let p = new Parent(c);
  let _use = p.child.id;
  // Synthesized Parent destructor must release/destroy Child on scope exit.
}

function makeParentRc(id: i32): Parent {
  let c = new Child(id);
  let p = new Parent(c);
  return p;
}

export function test_p0_raii_throw_and_rc(): i32 {
  arenaInit(4);

  // 1. Throwing a local RAII/RC object must NOT destroy it before returning to catch.
  gErrDtor = 0;
  let caughtCode = 0;
  try {
    let _x = throwLocalErr(123);
  } catch (e) {
    caughtCode = e.code;
  }
  if (caughtCode != 123) return 1;

  // 2. For.extra RAII resource must run its destructor when loop finishes.
  gForDtor = 0;
  let _s = runForExtra();
  if (gForDtor != 1) return 2;

  // 3. Parent with Child field (no explicit Parent destructor) must destroy Child.
  gChildDtor = 0;
  runParentRc();
  if (gChildDtor != 1) return 3;

  // 4. Escaping RC-allocated Parent must wire synthesized Parent_destructor via rcSetRawDtor.
  gChildDtor = 0;
  {
    let p = makeParentRc(99);
    if (p.child.id != 99) return 4;
  }
  if (gChildDtor != 1) return 5;

  return 0;
}

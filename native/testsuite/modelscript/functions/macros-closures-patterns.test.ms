// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests macro functions (`quote { ... }`), inferred capture types, mutable reference captures, and match guards / destructuring.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";

macro function addTwice(a: i32, b: i32): i32 {
  return quote { (a) + (a) + (b); };
}

macro function swapI32(x: i32, y: i32): void {
  quote {
    let tmp = x;
    x = y;
    y = tmp;
  };
}

enum Stage {
  Idle,
  Active(i32),
}

function scoreStage(s: Stage): i32 {
  switch (s) {
    Active(v) if v > 10 => { return v * 2; }
    Active(v) => { return v; }
    Idle => { return 0; }
  }
  return -1;
}

function callVoid(f: () => void): void {
  f();
}

export function test_macros_closures_and_patterns(): i32 {
  arenaInit(4);

  // Hygienic macro expansion in expr and stmt positions
  let tmp = 100;
  let u = 3;
  let v = 9;
  swapI32(u, v);
  if (u != 9 || v != 3 || tmp != 100) return 1;
  if (addTwice(5, 32) != 42) return 2;

  // Unannotated pointer capture + mutable ref capture
  unsafe {
    let m = alloc(4) as i32*;
    m[0] = 6;
    let count = 10;
    let bump = () => {
      unsafe { count += m[0]; }
    };
    bump();
    callVoid(bump);
    if (count != 22) return 3;
  }

  // Match if guards + tuple destructuring
  if (scoreStage(Stage.Active(15)) != 30) return 4;
  if (scoreStage(Stage.Active(4)) != 4) return 5;
  let pair = (17, 25);
  let (a, b) = pair;
  if (a + b != 42) return 6;
  return 0;
}

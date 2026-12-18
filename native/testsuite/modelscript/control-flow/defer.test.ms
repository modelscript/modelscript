// SPDX-License-Identifier: AGPL-3.0-or-later
let gLog: i32 = 0;
function log(d: i32): void { gLog = gLog * 10 + d; }

function fallThrough(): void {
  defer log(2);
  log(1);
}

function lifo(): void {
  defer log(1);
  defer log(2);
  defer log(3);
}

function earlyReturn(x: i32): i32 {
  defer log(9);
  if (x > 0) return 1;
  log(5);
  return 0;
}

function returnValueBeforeDefer(): i32 {
  let v: i32 = 7;
  defer v = 100;
  return v;
}

function loopBody(): i32 {
  let i: i32 = 0;
  while (i < 3) {
    defer log(i + 1);
    i += 1;
    if (i == 2) continue;
    log(0);
  }
  return i;
}

export function test_defer_fallthrough(): i32 {
  gLog = 0; fallThrough();
  if (gLog != 12) return 1;
  return 0;
}

export function test_defer_lifo(): i32 {
  gLog = 0; lifo();
  if (gLog != 321) return 1;
  return 0;
}

export function test_defer_early_return(): i32 {
  gLog = 0;
  if (earlyReturn(1) != 1) return 1;
  if (gLog != 9) return 2;
  gLog = 0;
  if (earlyReturn(0) != 0) return 3;
  if (gLog != 59) return 4;
  return 0;
}

export function test_defer_return_value_evaluated_first(): i32 {
  if (returnValueBeforeDefer() != 7) return 1;
  return 0;
}

export function test_defer_in_loop_with_continue(): i32 {
  gLog = 0;
  if (loopBody() != 3) return 1;
  // Deferred statements read variables at scope exit (Zig-style): i is already incremented.
  // iter1: log(0), exit log(2); iter2: continue, exit log(3); iter3: log(0), exit log(4) => 2304
  if (gLog != 2304) return 2;
  return 0;
}

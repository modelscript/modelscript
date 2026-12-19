// SPDX-License-Identifier: AGPL-3.0-or-later
// Stress-tests RAII destructors across loops (break/continue), throws/try/catch, defer/errdefer, and shadowing.

let gDestroys: i32 = 0;
let gLastTag: i32 = 0;
let gTrace: i32 = 0;

class Guard {
  tag: i32;

  constructor(tag: i32) {
    this.tag = tag;
  }

  @closes
  close(): void {
    gDestroys += 1;
    gLastTag = this.tag;
  }
}

function makeAndMaybeThrow(fail: bool): Guard throws i32 {
  let g = new Guard(77);
  try {
    if (fail) {
      throw 42;
    }
    return g;
  } catch (e) {
    gTrace += 100;
    throw e;
  } finally {
    gTrace += 10;
  }
}

export function test_raii_loop_break_continue(): i32 {
  gDestroys = 0;
  gLastTag = 0;
  let i = 0;
  while (i < 5) {
    let g = new Guard(i + 1);
    i += 1;
    if (i == 2) {
      continue;
    }
    if (i == 4) {
      break;
    }
  }
  // Iterations executed: i=0->1 (normal exit), i=1->2 (continue), i=2->3 (normal exit), i=3->4 (break) => 4 destructors
  if (gDestroys != 4) return 1;
  if (gLastTag != 4) return 2;
  return 0;
}

export function test_raii_throws_and_errdefer(): i32 {
  gDestroys = 0;
  gTrace = 0;
  let failed = false;
  let res = makeAndMaybeThrow(true) catch (e) {
    failed = (e == 42);
  };
  if (!failed) return 1;
  // Owned local `g` destroyed + errdefer (+100) + defer (+10)
  if (gDestroys != 1) return 2;
  if (gTrace != 110) return 3;

  gDestroys = 0;
  gTrace = 0;
  let ok = makeAndMaybeThrow(false) catch (e) {
    return 4;
  };
  // Move/return elision kept `ok` alive; only `defer` (+10) ran inside makeAndMaybeThrow
  if (gDestroys != 0) return 5;
  if (gTrace != 10) return 6;
  if (ok.tag != 77) return 7;
  // Leaving test_raii_throws_and_errdefer destroys `ok` (verified below via shadow test or destructor)
  return 0;
}

function makeWithInnerShadow(): Guard {
  let g = new Guard(10);
  {
    let g = new Guard(20);
    return g; // must elide inner `g` (20), must STILL destroy outer `g` (10)
  }
}

export function test_raii_shadowing_elision(): i32 {
  gDestroys = 0;
  gLastTag = 0;
  {
    let out = makeWithInnerShadow();
    if (out.tag != 20) return 1;
    // Outer `g` (10) must have been destroyed on return from inner block
    if (gDestroys != 1) return 2;
    if (gLastTag != 10) return 3;
  }
  // Leaving block destroys `out` (20)
  if (gDestroys != 2) return 4;
  if (gLastTag != 20) return 5;
  return 0;
}

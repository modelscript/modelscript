// SPDX-License-Identifier: AGPL-3.0-or-later
// Regression test: `try/finally`, `critical` exit barrier, and RAII destructors
// must all run in LIFO order when a throw occurs inside expression-level `Block`s
// synthesized by `passes/throws.ms` for short-circuit `&&` / `||`, ternary `a if c else b`,
// and `while` conditions.

let gLog: i32 = 0;
function log(d: i32): void {
  gLog = gLog * 10 + d;
}

class Guard {
  tag: i32;

  constructor(tag: i32) {
    this.tag = tag;
  }

  @closes
  close(): void {
    log(this.tag);
  }
}

function mayThrowBool(fail: bool): bool throws i32 {
  if (fail) throw 99;
  return true;
}

function mayThrowI32(fail: bool): i32 throws i32 {
  if (fail) throw 77;
  return 42;
}

function shortCircuitAnd(cond: bool, fail: bool): i32 throws i32 {
  let g = new Guard(1);
  let ok = false;
  try {
    try {
      synchronized (gLog) {
        try {
          ok = cond && mayThrowBool(fail);
        } finally {
          log(4);
        }
      }
    } catch (e) {
      log(3);
      throw e;
    }
  } finally {
    log(2);
  }
  return 10 if ok else 20;
}

function ternaryThrow(cond: bool, fail: bool): i32 throws i32 {
  let g = new Guard(1);
  let v = 0;
  try {
    try {
      synchronized (gLog) {
        try {
          v = mayThrowI32(fail) if cond else 5;
        } finally {
          log(4);
        }
      }
    } catch (e) {
      log(3);
      throw e;
    }
  } finally {
    log(2);
  }
  return v;
}

function tryBlockShortCircuit(cond: bool, fail: bool): i32 {
  let caught = 0;
  try {
    let g = new Guard(1);
    synchronized (gLog) {
      try {
        let ok = cond && mayThrowBool(fail);
        if (ok) log(8);
      } finally {
        log(4);
      }
    }
  } catch (e) {
    caught = e;
    log(9);
  } finally {
    log(2);
  }
  return caught;
}

function tryBlockWhileCond(fail: bool): i32 {
  let caught = 0;
  try {
    let g = new Guard(1);
    let steps = 0;
    while (steps == 0 && mayThrowBool(fail)) {
      try {
        steps += 1;
        log(6);
      } finally {
        log(5);
      }
    }
  } catch (e) {
    caught = e;
    log(9);
  } finally {
    log(2);
  }
  return caught;
}

export function test_short_circuit_and_throws_runs_defers_and_raii(): i32 {
  // Throwing path: critical defer(4), errdefer(3), defer(2), Guard destructor(1) => 4321
  gLog = 0;
  let r1 = shortCircuitAnd(true, true) catch -1;
  if (r1 != -1) return 1;
  if (gLog != 4321) return 2;

  // Short-circuited false path: does NOT throw, errdefer skipped => critical defer(4), defer(2), Guard(1) => 421
  gLog = 0;
  let r2 = shortCircuitAnd(false, true) catch -1;
  if (r2 != 20) return 3;
  if (gLog != 421) return 4;

  // Non-throwing evaluated path => 421
  gLog = 0;
  let r3 = shortCircuitAnd(true, false) catch -1;
  if (r3 != 10) return 5;
  if (gLog != 421) return 6;
  return 0;
}

export function test_ternary_throws_runs_defers_and_raii(): i32 {
  // Throwing path: critical defer(4), errdefer(3), defer(2), Guard(1) => 4321
  gLog = 0;
  let r1 = ternaryThrow(true, true) catch -1;
  if (r1 != -1) return 1;
  if (gLog != 4321) return 2;

  // Unevaluated else branch: does NOT throw => 421
  gLog = 0;
  let r2 = ternaryThrow(false, true) catch -1;
  if (r2 != 5) return 3;
  if (gLog != 421) return 4;

  // Non-throwing evaluated branch => 421
  gLog = 0;
  let r3 = ternaryThrow(true, false) catch -1;
  if (r3 != 42) return 5;
  if (gLog != 421) return 6;
  return 0;
}

export function test_try_block_short_circuit_and_while_cond(): i32 {
  // Break inside try-block `&&` runs critical finally(4), Guard(1), catch(9), then outer finally(2) => 4192
  gLog = 0;
  let c1 = tryBlockShortCircuit(true, true);
  if (c1 != 99) return 1;
  if (gLog != 4192) return 2;

  // Break inside while condition runs Guard(1) ONCE (not twice!), catch(9), then outer finally(2) => 192
  gLog = 0;
  let c2 = tryBlockWhileCond(true);
  if (c2 != 99) return 3;
  if (gLog != 192) return 4;

  // Non-throwing while runs body(6), loop finally(5), Guard(1), then outer finally(2) => 6512
  gLog = 0;
  let c3 = tryBlockWhileCond(false);
  if (c3 != 0) return 5;
  if (gLog != 6512) return 6;
  return 0;
}

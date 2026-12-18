// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests @effects(...), @profile(...), @interrupt(...), @task(...), shorthand effect annotations,
// and contextual `critical { ... }` blocks (while keeping `let critical = ...` working).

let counter: i32 = 0;

@effects(no_alloc, no_throws)
function pureHelper(a: i32, b: i32): i32 {
  return a * 3 + b;
}

@effects(no_alloc, no_throws)
function callerHelper(x: i32): i32 {
  return pureHelper(x, 7);
}

@effects(no_alloc, no_block, no_throws)
function rtKernelStep(v: i32): i32 {
  return v + 10;
}

@profile(realtime)
function rtControlLoop(n: i32): i32 {
  let acc = 0;
  for (let i = 0; i < n; i += 1) {
    acc += rtKernelStep(i);
  }
  return acc;
}

@interrupt(irq: 4, priority: 2)
function timerIsr(): void {
  critical {
    counter += 1;
  }
}

@task(priority: 1, no_alloc)
function sensorTask(v: i32): i32 {
  let out = 0;
  critical {
    out = pureHelper(v, counter);
  }
  return out;
}

@pure
function pureAdd(a: i32, b: i32): i32 {
  let counter = a + b; // shadowing global is allowed in @pure
  counter += 1;
  return counter;
}

export function test_effects_and_critical(): i32 {
  if (callerHelper(5) != 22) return 1;
  // rtControlLoop(4) = 10 + 11 + 12 + 13 = 46
  if (rtControlLoop(4) != 46) return 2;

  counter = 0;
  timerIsr();
  timerIsr();
  if (counter != 2) return 3;

  // sensorTask(10) = 10 * 3 + 2 = 32
  if (sensorTask(10) != 32) return 4;

  // pureAdd(3, 4) = 8
  if (pureAdd(3, 4) != 8) return 5;

  // Contextual keyword check: `critical` remains usable as a variable name!
  let critical = 42;
  if (critical != 42) return 6;
  critical = critical + 8;
  if (critical != 50) return 7;

  return 0;
}

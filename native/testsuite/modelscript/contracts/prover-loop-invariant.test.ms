// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 6: Loop invariant verification on entry + discharge inside and after the loop.
function checkRange(i: i32, n: i32): i32 {
  require i >= 0 && i <= n;
  return i;
}

function requireAtLeast(x: i32, lo: i32): i32 {
  require x >= lo;
  return x;
}

@verified
function runLoop(n: i32): i32 {
  require n >= 0;
  let i = 0;
  let acc = 0;
  while (i < n) {
    invariant i >= 0 && i <= n;
    acc += checkRange(i, n);
    i += 1;
  }
  return acc + requireAtLeast(i, n);
}

export function test_prover_loop_invariant(): i32 {
  if (runLoop(0) != 0) return 1;
  if (runLoop(5) != 15) return 2;
  return 0;
}

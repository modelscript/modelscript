// SPDX-License-Identifier: AGPL-3.0-or-later

struct Pair {
  a: i32;
  b: f64;
}

// Function declared BEFORE the unannotated globals below (tests Pass 1.5 inference)
function readForwardGlobals() {
  return gScale + (gCount as f64);
}

const gScale = 2.5;
let gCount = 4;
const gBase = 16 as usize;

function doubleVal(x: i32) {
  return x * 2;
}

function noopHelper(x: i32) {
  let tmp = x + 1;
  if (tmp < 0) return;
}

export function test_type_inference(): i32 {
  // Local let / const inference
  let n = 21;
  const pi = 3.5;
  let ok = n > 10;
  let p = Pair { a: n, b: pi };

  if (!ok) return 1;
  if (p.a != 21) return 2;
  if (p.b < 3.4 || p.b > 3.6) return 3;

  // Inferred function return types
  if (doubleVal(n) != 42) return 4;
  noopHelper(n);

  // Forward-referenced inferred globals
  let sum = readForwardGlobals();
  if (sum < 6.4 || sum > 6.6) return 5;
  if (gBase != (16 as usize)) return 6;

  return 0;
}

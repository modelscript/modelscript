// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 13D: First-class `test "name" { ... }` blocks, automatic throws catching,
// contextual keyword preservation, and coexistence with `export function test_*(): i32`.

struct MathError {
  code: i32;
}

function checkedDiv(a: i32, b: i32): i32 throws MathError {
  if (b == 0) {
    throw MathError { code: 42 };
  }
  return a / b;
}

function doubleValue(x: i32): i32 {
  return x * 2;
}

test "basic arithmetic and assertions" {
  let sum = doubleValue(10) + 22;
  if (sum != 42) return 1;
}

test "implicit void return on normal exit" {
  let test = 7;
  let result = test * 6;
  if (result != 42) return 1;
  return;
}

test "explicit integer return preserved" {
  let ok = doubleValue(3) == 6;
  if (!ok) return 9;
  return 0;
}

test "calling throwing helper that succeeds" {
  let q = checkedDiv(84, 2);
  if (q != 42) return 1;
}

test "catching throwing helper inside test block" {
  let recovered = 0;
  try {
    let _ = checkedDiv(10, 0);
  } catch (e) {
    recovered = e.code;
  }
  if (recovered != 42) return 1;
}

export function test_legacy(): i32 {
  let test = 21;
  if (doubleValue(test) != 42) return 1;
  return 0;
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Variadic type packs (`<...Ts>`), pack expansion in call args (`...args`), and `(...Cs) => i32` function types.

function sum2(a: i32, b: i32): i32 {
  return a + b;
}

function sum3(a: i32, b: i32, c: i32): i32 {
  return a + b + c;
}

function forwardToSum2<...Ts>(...args: Ts): i32 {
  return sum2(...args);
}

function forwardToSum3<...Ts>(...args: Ts): i32 {
  return sum3(...args);
}

function invoke<...Cs>(f: (...Cs) => i32, ...args: Cs): i32 {
  return f(...args);
}

export function test_variadic_packs(): i32 {
  if (forwardToSum2(10, 32) != 42) return 1;
  if (forwardToSum3(1, 2, 3) != 6) return 2;
  if (invoke(sum2, 20, 22) != 42) return 3;
  if (invoke(sum3, 4, 5, 6) != 15) return 4;
  return 0;
}

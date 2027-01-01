// SPDX-License-Identifier: AGPL-3.0-or-later
// Track D tests: `$ident`, `${expr}`, and `$...stmts;` splicing inside `quote { ... }`.

macro function scaleAdd(x: i32, y: i32): i32 {
  return quote { ($x * 2) + $y; };
}

macro function addConstExpr(x: i32, a: i32, b: i32): i32 {
  return quote { $x + ${a * b + 1}; };
}

macro function unrollAccum(dst: i32, n: i32): void {
  let stmts = stmtList();
  for (let i = 1; i <= n; i += 1) {
    stmts.push(quote { $dst = $dst + ${i}; });
  }
  return quote {
    $...stmts;
  };
}

macro function swapHygienic(a: i32, b: i32): void {
  quote {
    let tmp = $a;
    $a = $b;
    $b = tmp;
  };
}

export function test_quote_splice(): i32 {
  // 1. `$ident` splice
  if (scaleAdd(10, 5) != 25) return 1;

  // 2. `${expr}` comptime splice
  if (addConstExpr(10, 3, 4) != 23) return 2;

  // 3. `$...stmts;` statement-list splice from imperative macro loop
  let acc: i32 = 0;
  unrollAccum(acc, 6);
  if (acc != 21) return 3;

  // 4. Hygiene: caller's `tmp` must not be clobbered by macro's `tmp`.
  let tmp: i32 = 777;
  let u: i32 = 11;
  let v: i32 = 99;
  swapHygienic(u, v);
  if (u != 99 || v != 11 || tmp != 777) return 4;

  return 0;
}

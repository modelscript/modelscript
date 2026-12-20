// SPDX-License-Identifier: AGPL-3.0-or-later
@effects(no_recursion)
function leaf(x: i32): i32 {
  return x + 1;
}

@effects(no_recursion)
function midA(x: i32): i32 {
  return leaf(x) + leaf(x + 1);
}

@effects(no_recursion)
function midB(x: i32): i32 {
  return midA(x) + leaf(x);
}

@effects(no_recursion, no_alloc)
function sumRange(n: i32): i32 {
  let acc = 0;
  let i = 1;
  while (i <= n) {
    acc = acc + i;
    i = i + 1;
  }
  return acc;
}

@effects(no_recursion)
export function main(): i32 {
  let a = midB(2); // (3 + 4) + 3 = 10
  let s = sumRange(4); // 10
  return a - s;
}

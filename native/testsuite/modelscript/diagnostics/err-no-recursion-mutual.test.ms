// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: may transitively recurse
function even(n: i32): i32 {
  if (n == 0) {
    return 1;
  }
  return odd(n - 1);
}

function odd(n: i32): i32 {
  if (n == 0) {
    return 0;
  }
  return even(n - 1);
}

@effects(no_recursion)
function entry(): i32 {
  return even(4);
}

export function main(): i32 {
  return entry() - 1;
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: ambiguous generic specialization for 'Pair'

struct Pair<A, B> {
  first: A;
  second: B;
}

struct Pair<i32, U> {
  first: i32;
  second: U;
}

struct Pair<T, f64> {
  first: T;
  second: f64;
}

export function main(): i32 {
  let p = Pair<i32, f64> { first: 1, second: 2.0 };
  return p.first;
}

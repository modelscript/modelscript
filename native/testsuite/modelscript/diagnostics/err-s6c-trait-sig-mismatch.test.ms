// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: has incompatible signature

interface Scorer {
  score(x: i32): i32;
}

struct BadParam implements Scorer {
  score(x: f64): i32 {
    return 0;
  }
}

struct BadReturn implements Scorer {
  score(x: i32): f64 {
    return 0.0;
  }
}

function runScorer<T: Scorer>(s: T): i32 {
  return s.score(1);
}

export function main(): i32 {
  let a = BadParam {};
  let b = BadReturn {};
  return runScorer<BadParam>(a) + runScorer<BadReturn>(b);
}

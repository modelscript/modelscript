// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests labeled `break` and `continue` on nested `for` and `while` loops,
// including unlabeled `break`/`continue` targeting the innermost loop
// and `switch` nested inside a labeled loop.

export function test_labeled_for_break(): i32 {
  let hit = -1;
  let steps = 0;
  outer: for (let i = 0; i < 5; i += 1) {
    for (let j = 0; j < 5; j += 1) {
      steps += 1;
      if (i == 2 && j == 3) {
        hit = i * 10 + j;
        break outer;
      }
    }
  }
  if (hit != 23) return 1;
  // i=0: 5, i=1: 5, i=2: j=0,1,2,3 (4) => 14
  if (steps != 14) return 2;
  return 0;
}

export function test_labeled_for_continue(): i32 {
  let sum = 0;
  outer: for (let i = 0; i < 4; i += 1) {
    for (let j = 0; j < 4; j += 1) {
      if (j == 2) continue outer;
      sum += i * 10 + j;
    }
    // Unreachable because inner loop always hits j == 2
    sum += 1000;
  }
  // j in {0, 1} for i in {0, 1, 2, 3}:
  // (0+1) + (10+11) + (20+21) + (30+31) = 1 + 21 + 41 + 61 = 124
  if (sum != 124) return 1;
  return 0;
}

export function test_labeled_while_break_and_continue(): i32 {
  let sum = 0;
  let i = 0;
  outer: while (i < 6) {
    i += 1;
    let j = 0;
    while (j < 5) {
      j += 1;
      if (i == 4 && j == 2) break outer;
      if (j == 3) continue outer;
      sum += j;
    }
    sum += 1000;
  }
  // i=1: j=1,2 (sum += 3); i=2: j=1,2 (sum += 3); i=3: j=1,2 (sum += 3); i=4: j=1 (sum += 1), j=2 breaks outer
  // total = 10
  if (sum != 10) return 1;
  return 0;
}

export function test_unlabeled_targets_innermost(): i32 {
  let sum = 0;
  outer: for (let i = 0; i < 3; i += 1) {
    for (let j = 0; j < 5; j += 1) {
      if (j == 1) continue;
      if (j == 3) break;
      sum += j;
    }
    sum += 10;
  }
  // Each outer iter: j=0, j=2 => 2, plus 10 => 12. 3 * 12 = 36
  if (sum != 36) return 1;
  return 0;
}

export function test_labeled_loop_with_switch(): i32 {
  let acc = 0;
  outer: for (let i = 0; i < 5; i += 1) {
    switch (i) {
      case 1:
        acc += 1;
        break;
      case 2:
        acc += 100;
        continue outer;
      case 3:
        acc += 10;
        break outer;
      default:
        acc += 2;
        break;
    }
    acc += 5;
  }
  // i=0: default (+2), after switch (+5) => 7
  // i=1: case 1 (+1), after switch (+5) => 13
  // i=2: case 2 (+100), continue outer (skips +5) => 113
  // i=3: case 3 (+10), break outer => 123
  if (acc != 123) return 1;
  return 0;
}

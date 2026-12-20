// SPDX-License-Identifier: AGPL-3.0-or-later
let gLog: i32 = 0;

function record(d: i32): void {
  gLog = gLog * 10 + d;
}

export function test_p0_defer_labeled_and_switch(): i32 {
  // 1. `continue` inside `switch` must run enclosing loop-iteration finally (not stop at synthetic switch wrapper).
  gLog = 0;
  let i = 0;
  while (i < 2) {
    try {
      i += 1;
      switch (i) {
        case 1: {
          continue;
        }
        default: {
          record(9);
        }
      }
    } finally {
      record(i + 1);
    }
  }
  if (gLog != 293) return 1;

  // 2. Labeled `break outer;` must run finally blocks from inner loop AND outer loop iteration.
  gLog = 0;
  outer: while (true) {
    try {
      while (true) {
        try {
          break outer;
        } finally {
          record(2);
        }
      }
    } finally {
      record(1);
    }
  }
  if (gLog != 21) return 2;

  return 0;
}

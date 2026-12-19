// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: use '==' instead of '='
entity BadConstraint {
  x: f64;
  y: f64;

  constraint {
    x = y;
  }
}

export function main(): i32 {
  return 0;
}

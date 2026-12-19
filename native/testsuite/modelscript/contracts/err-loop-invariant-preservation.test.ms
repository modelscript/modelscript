// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: loop invariant violated in loop body
// Inductive loop invariant preservation check detects `i = -1` violating `invariant i >= 0`.
export function main(): i32 {
  let i = 0;
  let n = 5;
  while (i < n) {
    invariant i >= 0;
    i = -1;
  }
  return i;
}

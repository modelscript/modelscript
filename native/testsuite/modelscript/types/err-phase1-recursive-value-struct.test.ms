// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: recursive value struct has infinite size
struct BadNode {
  val: i32;
  next: BadNode;
}

export function main(): i32 {
  return 0;
}

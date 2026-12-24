// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: pointer index out of bounds for statically known allocation

export function main(): i32 {
  let buf: i32* = [10, 20, 30];
  return buf[3];
}

// SPDX-License-Identifier: AGPL-3.0-or-later
/* block
   comment */
export function test_comments(): i32 {
  // line comment
  let x: i32 = 1; /* inline */
  return x - 1;
}

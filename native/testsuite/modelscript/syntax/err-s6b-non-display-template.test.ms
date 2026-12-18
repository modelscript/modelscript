// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: does not implement 'Display'
// Track S6B negative test: interpolating a non-Display struct in a template string must error at compile time.
import { String } from "@modelscript/std/text";

struct Opaque {
  a: i32;
}

export function test_non_display_error(): i32 {
  let o = Opaque { a: 1 };
  let s: String = `bad=${o}`;
  return s.len as i32;
}

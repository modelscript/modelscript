// SPDX-License-Identifier: AGPL-3.0-or-later
// Regression test for ergonomic StringView literals ("hello"), C-string literals (c"hello"),
// byte-slice literals (b"hello"), and raw string literals (r"a\nb").
import { StringView } from "@modelscript/std/text/string-view";

struct Named {
  name: StringView;
  tag: StringView;
}

function measureView(v: StringView): isize {
  return v.len;
}

function makeOk(): StringView {
  return "ok";
}

function pickView(flag: bool): StringView {
  return "yes" if flag else "no";
}

export function test_string_view_implicit_literals(): i32 {
  let s: StringView = "hello";
  if (s.len != 5) return 1;
  if (!s.equals("hello")) return 2;
  if (s.equals("world")) return 3;
  if (s[0] != 104u8 || s[4] != 111u8) return 4;

  // Embedded escape sequence: compile-time decoded byte length is 3 ('a', '\n', 'b').
  let esc: StringView = "a\nb";
  if (esc.len != 3) return 5;
  if (esc[0] != 97u8 || esc[1] != 10u8 || esc[2] != 98u8) return 6;

  // Function argument expecting StringView.
  if (measureView("world") != 5) return 7;
  if (measureView("") != 0) return 8;

  // Return value from `: StringView` function and ternary.
  let ok = makeOk();
  if (ok.len != 2 || !ok.equals("ok")) return 9;
  if (!pickView(true).equals("yes")) return 10;
  if (!pickView(false).equals("no")) return 11;

  // Record literal field of type StringView.
  let rec = Named { name: "abc", tag: "v1" };
  if (rec.name.len != 3 || !rec.name.equals("abc")) return 12;
  if (rec.tag.len != 2 || !rec.tag.equals("v1")) return 13;

  // Reassignment of StringView local.
  s = "updated";
  if (s.len != 7 || !s.equals("updated")) return 14;

  // Raw string literal preserves backslash verbatim.
  let raw: StringView = r"a\nb";
  if (raw.len != 4) return 15;
  if (raw[1] != 92u8 || raw[2] != 110u8) return 16;

  return 0;
}

export function test_c_string_literal(): i32 {
  let cp: u8* = c"hi";
  if (cp[0] != 104u8) return 1;
  if (cp[1] != 105u8) return 2;
  if (cp[2] != 0u8) return 3;

  let empty = c"";
  if (empty[0] != 0u8) return 4;

  return 0;
}

export function test_byte_slice_literal(): i32 {
  let bs: u8[] = b"abc";
  if (bs.len != 3) return 1;
  if (bs[0] != 'a' || bs[1] != 'b' || bs[2] != 'c') return 2;

  let esc = b"x\ny";
  if (esc.len != 3) return 3;
  if (esc[0] != 'x' || esc[1] != 10u8 || esc[2] != 'y') return 4;

  return 0;
}

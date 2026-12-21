// SPDX-License-Identifier: AGPL-3.0-or-later
// Track S6B regression tests:
// - Default `"hello"` literals as immutable `String` (`let s = "hello"`, `s.len`, `s + "!"`, `"a" == "a"`)
// - Preservation of `c"..."` as `u8*`, `"foo" as u8*`, `"foo" as usize`, and `b"..."` as `u8[]`
// - `Display` interface dispatch inside `${expr}` template strings (both `implements Display` and `impl Display for T`)
// - Unsigned decimal formatting for `u32`, `u16`, `u8` with high bits set
// - `String.split`, `replace`, `toLowerCase`, `toUpperCase`, `trimStart`, `trimEnd`
// - `String`-based `Error.describe()`, `Formatter.text()`, `Formatter.toString()`, `panicString`/`expect`
import { arenaInit } from "@modelscript/std/mem/arena";
import { Display } from "@modelscript/std/core/ops";
import { Error, ERROR_KIND_NOT_FOUND, ERROR_KIND_PERMISSION_DENIED } from "@modelscript/std/core/error";
import { String, String, StringBuffer, ByteBuffer } from "@modelscript/std/text";
import { Formatter } from "@modelscript/std/fmt";
import { assertEqual, assertFalse, assertTrue, expect } from "@modelscript/std/test/assert";

struct Point implements Display {
  x: i32;
  y: i32;

  toString(): String {
    return `(${this.x}, ${this.y})`;
  }
}

class Label {
  text: String;

  constructor(t: String) {
    this.text = t;
  }
}

extend Label implements Display {
  toString(): String {
    return `Label[${this.text}]`;
  }
}

function makeDisplayMsg(p: Point, lbl: Label): String {
  return `pt=${p}, lbl=${lbl}`;
}

export function test_default_string_literals(): i32 {
  arenaInit(16);

  // Untyped `let s = "hello"` defaults to immutable String
  let s = "hello";
  if (assertEqual(s.len, 5 as isize) != 0) return 1;
  let ex = s + "!";
  if (assertTrue(ex == "hello!") != 0) return 2;
  if (assertTrue(ex.len == 6) != 0) return 3;

  // Two distinct string literals compare by content, not pointer address
  if (assertTrue("a" == "a") != 0) return 4;
  if (assertFalse("a" != "a") != 0) return 5;
  if (assertTrue("a" != "b") != 0) return 6;
  if (assertTrue("apple" < "banana") != 0) return 7;

  // Direct literal chaining and method access
  if (assertEqual("hello".len, 5 as isize) != 0) return 8;
  let joined = "foo" + "bar";
  if (assertTrue(joined == "foobar") != 0) return 9;
  if (assertEqual(joined.len, 6 as isize) != 0) return 10;
  if (assertTrue("hi".toUpperCase() == "HI") != 0) return 11;

  // Reassignment of inferred String local
  s = "world";
  if (assertTrue(s == "world") != 0) return 12;

  // Explicit casts and prefixes remain 100% intact
  let cp: u8* = c"hi";
  unsafe {
    if (cp[0] != 104u8 || cp[1] != 105u8 || cp[2] != 0u8) return 13;
  }
  let p = "foo" as u8*;
  unsafe {
    if (p[0] != 102u8 || p[3] != 0u8) return 14;
  }
  let u = "foo" as usize;
  if (assertTrue(u != 0 as usize) != 0) return 15;
  let rawBytes: u8[] = b"xy";
  if (assertEqual(rawBytes.len, 2 as isize) != 0) return 16;

  // String and String remain unified alias
  let sv: String = s;
  if (assertTrue(sv == "world") != 0) return 17;
  return 0;
}

export function test_display_template_dispatch_and_unsigned(): i32 {
  arenaInit(16);

  // `implements Display` on struct
  let p = Point { x: 3, y: -4 };
  let ps = `point is ${p}`;
  if (assertTrue(ps == "point is (3, -4)") != 0) return 1;

  // `impl Display for T` on class
  let lbl = new Label("ok");
  let ls = `got ${lbl}`;
  if (assertTrue(ls == "got Label[ok]") != 0) return 2;

  // Combined in helper function returning String
  let combined = makeDisplayMsg(p, lbl);
  if (assertTrue(combined == "pt=(3, -4), lbl=Label[ok]") != 0) return 3;

  // StringBuffer implements Display
  let sb = new StringBuffer(8);
  sb.append("buf=");
  sb.appendI32(99);
  let sbs = `sb:${sb}`;
  if (assertTrue(sbs == "sb:buf=99") != 0) return 4;

  // Unsigned decimal formatting for u32 / u16 / u8 with high bits set
  let u32Max: u32 = 4294967295u32;
  let u16Max: u16 = 65535u16;
  let u8Max: u8 = 255u8;
  let uStr = `${u32Max}:${u16Max}:${u8Max}`;
  if (assertTrue(uStr == "4294967295:65535:255") != 0) return 5;

  let u32Hi: u32 = 2147483648u32;
  let u8Hi: u8 = 200u8;
  let uStr2 = `${u32Hi},${u8Hi}`;
  if (assertTrue(uStr2 == "2147483648,200") != 0) return 6;

  // Signed integers still format as signed
  let neg: i32 = -42;
  if (assertTrue(`${neg}` == "-42") != 0) return 7;
  return 0;
}

export function test_string_methods_split_replace_case_trim(): i32 {
  arenaInit(16);

  let padded = "  \t hello \r\n ";
  if (assertTrue(padded.trimStart() == "hello \r\n ") != 0) return 1;
  if (assertTrue(padded.trimEnd() == "  \t hello") != 0) return 2;
  if (assertTrue(padded.trim() == "hello") != 0) return 3;

  let parts = "a::b::c".split("::");
  if (assertEqual(parts.len, 3 as isize) != 0) return 4;
  if (assertTrue(parts.get(0) == "a") != 0) return 5;
  if (assertTrue(parts.get(1) == "b") != 0) return 6;
  if (assertTrue(parts.get(2) == "c") != 0) return 7;

  let bparts = "x,y,z".splitByte(44u8);
  if (assertEqual(bparts.len, 3 as isize) != 0) return 8;
  if (assertTrue(bparts.get(1) == "y") != 0) return 9;

  // replace (grow, shrink, no-op, empty needle)
  let r1 = "foo bar foo".replace("foo", "bazqux");
  if (assertTrue(r1 == "bazqux bar bazqux") != 0) return 10;
  let r2 = "aaaa".replace("aa", "b");
  if (assertTrue(r2 == "bb") != 0) return 11;
  let r3 = "hello".replace("xyz", "!");
  if (assertTrue(r3 == "hello") != 0) return 12;
  let r4 = "hello".replace("", "!");
  if (assertTrue(r4 == "hello") != 0) return 13;

  // toLowerCase / toUpperCase
  let mixed = "Hello, ModelScript 2026!";
  if (assertTrue(mixed.toLowerCase() == "hello, modelscript 2026!") != 0) return 14;
  if (assertTrue(mixed.toUpperCase() == "HELLO, MODELSCRIPT 2026!") != 0) return 15;
  // Already-lower / already-upper preserve bytes cleanly
  let low = "abc";
  if (assertTrue(low.toLowerCase() == "abc") != 0) return 16;
  let up = "ABC";
  if (assertTrue(up.toUpperCase() == "ABC") != 0) return 17;
  return 0;
}

export function test_std_text_diagnostics_migration(): i32 {
  arenaInit(16);

  // Error.describe() returns String; describeCString() preserved
  let e1 = Error.new(ERROR_KIND_NOT_FOUND, 44);
  if (assertTrue(e1.describe() == "not found") != 0) return 1;
  if (assertTrue(e1.toString() == "not found") != 0) return 2;
  let cDesc: u8* = e1.describeCString();
  unsafe {
    if (cDesc[0] != 110u8) return 3;
  }
  let e2 = Error.new(ERROR_KIND_PERMISSION_DENIED, 2);
  if (assertTrue(e2.describe() == "permission denied") != 0) return 4;

  // Formatter.text() accepts String and Formatter.toString() returns immutable snapshot
  let f = new Formatter();
  let dyn = "val" + "=";
  f.text(dyn).i32(7).text(" ").bool(true).text(" ").bool(false);
  let snap = f.toString();
  f.clear();
  f.text("OVERWRITTEN");
  if (assertTrue(snap == "val=7 true false") != 0) return 5;
  if (assertTrue(f.toView() == "OVERWRITTEN") != 0) return 6;

  // expect() accepts String (including template string) when condition is true
  expect(snap == "val=7 true false", `unexpected snap: ${snap}`);
  return 0;
}

// SPDX-License-Identifier: AGPL-3.0-or-later
import { arenaInit } from "@modelscript/std/mem/arena";
import { StringView } from "@modelscript/std/text/string-view";
import { StringBuffer } from "@modelscript/std/text/string-buffer";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { parseF64, parseI32, parseI64 } from "@modelscript/std/text/parse";
import { countCodePoints, decodeCodePoint, isValidUtf8 } from "@modelscript/std/text/utf8";
import { joinViews, replace, split, splitByte, toLowerAscii, toUpperAscii } from "@modelscript/std/text/ops";
import { Formatter } from "@modelscript/std/fmt";
import { Instant, unixTimeNanoseconds } from "@modelscript/std/sys/time";
import { Random, fillSecureBytes } from "@modelscript/std/sys/random";
import { environmentCount, getEnvironment } from "@modelscript/std/sys/env";
import { argumentCount } from "@modelscript/std/sys";
import { assertEqual, assertFalse, assertNearF64, assertTrue } from "@modelscript/std/test/assert";

function view(text: u8*): StringView {
  return StringView.fromCString(text as usize);
}

export function test_formatter(): i32 {
  arenaInit(16);
  let f: Formatter = new Formatter();
  f.text("x=").i32(-42).text(" y=").f64(2.5, 2).text(" h=").hex(255, 4).text(" ").bool(true).text(" ").u64(18446744073709551615 as u64).text(" ").i64(-9223372036854775807 as i64);
  let expected: StringView = view("x=-42 y=2.50 h=00ff true 18446744073709551615 -9223372036854775807" as u8*);
  if (assertTrue(f.toView().equals(expected)) != 0) return 1;
  let g: Formatter = new Formatter();
  g.i32(-2147483648).text(" ").f64(0.05, 3).text(" ").f64(-1.0, 0).text(" ").i32(0);
  if (assertTrue(g.toView().equals(view("-2147483648 0.050 -1 0" as u8*))) != 0) return 2;
  return 0;
}

export function test_parse(): i32 {
  arenaInit(16);
  if (assertEqual(try parseI32(view("42" as u8*)) catch -1, 42) != 0) return 1;
  if (assertEqual(try parseI32(view("-2147483648" as u8*)) catch 0, -2147483648) != 0) return 2;
  if (assertEqual(try parseI32(view("2147483648" as u8*)) catch -99, -99) != 0) return 3;
  if (assertEqual(try parseI32(view("12abc" as u8*)) catch -99, -99) != 0) return 4;
  if (assertEqual(try parseI32(view("" as u8*)) catch -99, -99) != 0) return 5;
  if (assertEqual(try parseI32(view("-" as u8*)) catch -99, -99) != 0) return 6;
  if (assertEqual(try parseI64(view("9223372036854775807" as u8*)) catch (0 as i64), 9223372036854775807 as i64) != 0) return 7;
  if (assertEqual(try parseI64(view("9223372036854775808" as u8*)) catch (-1 as i64), -1 as i64) != 0) return 8;
  if (assertNearF64(try parseF64(view("3.25" as u8*)) catch 0.0, 3.25, 0.0000001) != 0) return 9;
  if (assertNearF64(try parseF64(view("-1.5e2" as u8*)) catch 0.0, -150.0, 0.0000001) != 0) return 10;
  if (assertNearF64(try parseF64(view("1.2.3" as u8*)) catch -1.0, -1.0, 0.0) != 0) return 11;
  if (assertNearF64(try parseF64(view("e5" as u8*)) catch -1.0, -1.0, 0.0) != 0) return 12;
  return 0;
}

export function test_string_ops(): i32 {
  arenaInit(16);
  let a: StringView = view("  hello world  " as u8*);
  if (assertTrue(a.trim().equals(view("hello world" as u8*))) != 0) return 1;
  if (assertEqual(a.trim().find(view("world" as u8*)), 6 as isize) != 0) return 2;
  if (assertTrue(view("modelscript" as u8*).endsWith(view("script" as u8*))) != 0) return 3;
  if (assertFalse(view("modelscript" as u8*).endsWith(view("model" as u8*))) != 0) return 4;
  if (assertTrue(view("a" as u8*).compare(view("b" as u8*)) < 0) != 0) return 5;
  if (assertEqual(view("abc" as u8*).indexOf(99u8), 2 as isize) != 0) return 6;
  let s: StringBuffer = new StringBuffer(2);
  s.appendCString("n=" as u8*);
  s.appendI32(7);
  if (assertTrue(s.equals(view("n=7" as u8*))) != 0) return 7;
  if (assertEqual(s.cString()[3], 0u8) != 0) return 8;
  return 0;
}

export function test_utf8(): i32 {
  arenaInit(16);
  let ascii: StringView = view("abc" as u8*);
  if (assertTrue(isValidUtf8(ascii)) != 0) return 1;
  let b: ByteBuffer = new ByteBuffer(8);
  b.writeByte(195);
  b.writeByte(169);
  b.writeByte(226);
  b.writeByte(130);
  b.writeByte(172);
  if (assertTrue(isValidUtf8(b.toView())) != 0) return 2;
  if (assertEqual(decodeCodePoint(b.toView(), 0), 233) != 0) return 3;
  if (assertEqual(decodeCodePoint(b.toView(), 2), 8364) != 0) return 4;
  if (assertEqual(countCodePoints(b.toView()), 2 as isize) != 0) return 5;
  let bad: ByteBuffer = new ByteBuffer(4);
  bad.writeByte(195);
  bad.writeByte(40);
  if (assertFalse(isValidUtf8(bad.toView())) != 0) return 6;
  return 0;
}

export function test_time_random_env(): i32 {
  arenaInit(16);
  let start = try Instant.now() catch (e) { return 1; };
  if (assertTrue(start.elapsedNanoseconds() >= (0 as i64)) != 0) return 2;
  let now = try unixTimeNanoseconds() catch (0 as i64);
  if (assertTrue(now > (1600000000000000000 as i64)) != 0) return 3;

  let a: Random = Random.fromSeed(42 as u64);
  let b: Random = Random.fromSeed(42 as u64);
  if (assertTrue(a.nextU64() == b.nextU64()) != 0) return 4;
  for (let i = 0; i < 100; i += 1) {
    let v = a.nextI32Below(10);
    if (v < 0 || v >= 10) return 5;
    let f = a.nextF64();
    if (f < 0.0 || f >= 1.0) return 6;
  }
  let sys: Random = Random.fromSystem();
  if (assertTrue(sys.nextU64() != (0 as u64)) != 0) return 7;
  let bytes: ByteBuffer = new ByteBuffer(16);
  try fillSecureBytes(bytes.data as usize, 16) catch (e) { return 8; };

  if (assertTrue(environmentCount() > 0) != 0) return 9;
  if (assertTrue(getEnvironment(view("PATH" as u8*)).isSome()) != 0) return 10;
  if (assertTrue(getEnvironment(view("MODELSCRIPT_DOES_NOT_EXIST" as u8*)).isNone()) != 0) return 11;
  if (assertTrue(argumentCount() >= 0) != 0) return 12;
  return 0;
}

export function test_str_ops_split_replace_case(): i32 {
  arenaInit(16);
  let parts = splitByte(view("a,b,c" as u8*), 44u8);
  if (assertEqual(parts.len, 3 as isize) != 0) return 1;
  if (assertTrue(parts.get(1).equals(view("b" as u8*))) != 0) return 2;
  if (assertTrue(joinViews(parts, view("-" as u8*)).equals(view("a-b-c" as u8*))) != 0) return 3;

  let parts2 = split(view("one::two::three" as u8*), view("::" as u8*));
  if (assertEqual(parts2.len, 3 as isize) != 0) return 4;
  if (assertTrue(parts2.get(2).equals(view("three" as u8*))) != 0) return 5;

  let rep = replace(view("foo bar foo" as u8*), view("foo" as u8*), view("baz" as u8*));
  if (assertTrue(rep.equals(view("baz bar baz" as u8*))) != 0) return 6;
  if (assertTrue(toLowerAscii(view("Hello, World!" as u8*)).equals(view("hello, world!" as u8*))) != 0) return 7;
  if (assertTrue(toUpperAscii(view("Hello, World!" as u8*)).equals(view("HELLO, WORLD!" as u8*))) != 0) return 8;
  return 0;
}

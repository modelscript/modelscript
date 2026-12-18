// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase E5 regression tests: String / StringView unification, StringBuffer,
// String operators (+, ==, !=, <, <=, >, >=), template string interpolation,
// and view-lifetime safety across escaping returns.
import { String, StringView, StringBuffer, ByteBuffer } from "@modelscript/std/text";

function joinPair(a: String, b: String): String {
  return a + b;
}

function makeGreeting(name: String, count: i32): String {
  return `hello ${name}, count=${count}!`;
}

function clobberScratch(): i32 {
  let tmp = new ByteBuffer(256);
  for (let i = 0; i < 200; i += 1) {
    tmp.writeByte(88); // 'X'
  }
  return tmp.len as i32;
}

export function test_string_and_string_view_interop(): i32 {
  let s: String = "hello";
  let v: StringView = s;
  let back: String = v;
  if (back.len != 5) return 1;
  if (!back.equals("hello")) return 2;

  let cs: String = String.fromCString("world" as usize);
  if (cs.len != 5) return 3;
  if (!cs.equals("world")) return 4;

  let v2: StringView = StringView.fromCString("world" as usize);
  if (cs != v2) return 5;
  if (!(cs == v2)) return 6;
  return 0;
}

export function test_string_buffer_and_immutability(): i32 {
  let sb = new StringBuffer(8);
  sb.append("k=");
  sb.appendI32(-42);
  sb.append(", big=");
  sb.appendI64(9000000000 as i64);
  sb.append(", ok=");
  sb.appendBool(true);
  sb.append(", no=");
  sb.appendBool(false);

  let snap: String = sb.toString();
  let expected: String = "k=-42, big=9000000000, ok=true, no=false";
  if (snap != expected) return 1;

  // Mutating StringBuffer afterward must NOT mutate the previously returned String!
  sb.clear();
  sb.append("OVERWRITTEN_BUFFER_DATA");
  if (snap != expected) return 2;
  if (sb.view() != "OVERWRITTEN_BUFFER_DATA") return 3;
  if (snap == sb.view()) return 4;
  return 0;
}

export function test_string_operators(): i32 {
  // Content equality on two distinct buffers at different addresses
  let b1 = new ByteBuffer(16);
  b1.writeBytes("alpha" as u8*, 5);
  let b2 = new ByteBuffer(16);
  b2.writeBytes("alpha" as u8*, 5);
  let s1: String = b1.toView();
  let s2: String = b2.toView();
  if ((s1.data as usize) == (s2.data as usize)) return 1;
  if (!(s1 == s2)) return 2;
  if (s1 != s2) return 3;
  if (s1 != "alpha") return 4;
  if (!("alpha" == s2)) return 5;

  // Concatenation via `+` (including returning from helper function)
  let joined = joinPair("hello", " world");
  if (clobberScratch() != 200) return 6;
  if (joined != "hello world") return 7;
  let chained = joined + "!";
  if (chained != "hello world!") return 8;

  // Lexicographic ordering (<, <=, >, >=)
  let a: String = "apple";
  let b: String = "banana";
  let a2: String = "apple";
  if (!(a < b)) return 9;
  if (b < a) return 10;
  if (!(a <= b)) return 11;
  if (!(a <= a2)) return 12;
  if (!(b > a)) return 13;
  if (a > b) return 14;
  if (!(b >= a)) return 15;
  if (!(a >= a2)) return 16;
  if (a < a2 || a > a2) return 17;
  return 0;
}

export function test_template_strings(): i32 {
  // Plain template literal (zero allocation, immutable String)
  let plain = `hello`;
  if (plain.len != 5) return 1;
  if (plain != "hello") return 2;

  // Basic interpolation
  let name: String = "Ada";
  let hi = `hi ${name}!`;
  if (hi != "hi Ada!") return 3;

  // Expression, bool, and i64 interpolation
  let a = 17;
  let b = 25;
  let flag = true;
  let big64: i64 = -123456789012 as i64;
  let msg = `sum=${a + b}, ok=${flag}, big=${big64}`;
  if (msg != "sum=42, ok=true, big=-123456789012") return 4;

  // Escaped interpolation marker and backtick
  let esc = `literal \${not_interp} and \`tick\``;
  if (esc != "literal ${not_interp} and `tick`") return 5;

  // Escaping template string returned from helper must NOT dangle after scratch reuse!
  let greeting = makeGreeting("ModelScript", 5);
  if (clobberScratch() != 200) return 6;
  if (greeting != "hello ModelScript, count=5!") return 7;
  return 0;
}

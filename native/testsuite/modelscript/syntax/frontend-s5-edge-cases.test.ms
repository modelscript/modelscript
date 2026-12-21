// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave S5-Front regression tests (note: mentioning @lang("es") in a comment must NOT enable Spanish keywords!)
// Another comment with @lang("fr,ar") to verify comment-skipping in scanLangDirective.
import { arenaInit } from "@modelscript/std/mem/arena";

struct Point {
  x: i32;
  y: i32;
}

struct PrivTag {
  code: i32;
}

struct Pair<A, B> {
  first: A;
  second: B;
}

function privDefault(): i32 {
  return 7;
}

function makePrivTag(): PrivTag {
  return PrivTag { code: 42 };
}

function invokeMaker(f: () => PrivTag, bonus: i32 = privDefault()): i32 {
  return f().code + bonus;
}

class AsyncMethodHolder {
  val: i32;

  constructor(v: i32) {
    this.val = v;
  }

  async(): i32 {
    return this.val + 10;
  }
}

export function test_comment_lang_not_enabled(): i32 {
  // If @lang("es") were erroneously enabled from the top comment, `si` and `en` would be keywords.
  let si = 1;
  let en = 2;
  let para = 3;
  if (si + en + para != 6) return 1;
  return 0;
}

export function test_cast_bitwise_or(): i32 {
  let a: i64 = 4i64;
  let b: i32 = 3;
  let res: i32 = a as i32 | b;
  if (res != 7) return 1;
  let c: i32 = 8;
  let res2: i32 = a as i32 | b | c;
  if (res2 != 15) return 2;
  return 0;
}

export function test_record_lit_and_bitor(): i32 {
  let flags = 2;
  let p = Point { x: flags | 1, y: 4 };
  if (p.x != 3 || p.y != 4) return 1;
  let mask = flags | Point { x: 4, y: 0 }.x;
  if (mask != 6) return 2;
  return 0;
}

export function test_switch_break_in_while_loop(): i32 {
  let i = 0;
  let sum = 0;
  while (i < 4) {
    switch (i) {
      case 0:
        sum += 1;
        break;
      case 1:
        sum += 10;
        break;
      case 2:
        switch (sum) {
          case 11:
            sum += 100;
            break;
          default:
            sum += 999;
            break;
        }
        break;
      default:
        sum += 1000;
        break;
    }
    i += 1;
  }
  if (i != 4) return 1;
  if (sum != 1111) return 2;
  return 0;
}

export function test_async_method_name(): i32 {
  arenaInit(4);
  let h = new AsyncMethodHolder(32);
  if (h.async() != 42) return 1;
  return 0;
}

export function test_template_comments_and_hex_escape(): i32 {
  arenaInit(4);
  let x = 5;
  let s = `\x41:${/* block comment */ x + 1 // line comment
  }:Z`;
  if (s.len != 5) return 1;
  unsafe {
    if ((s.data[0] as i32) != 65) return 2; // 'A' from \x41
    if ((s.data[1] as i32) != ':') return 3;
    if ((s.data[2] as i32) != '6') return 4;
    if ((s.data[3] as i32) != ':') return 5;
    if ((s.data[4] as i32) != 'Z') return 6;
  }
  return 0;
}

export function test_private_type_generic_fn_default(): i32 {
  let p = Pair<i32, PrivTag> { first: 1, second: PrivTag { code: 99 } };
  if (p.first != 1 || p.second.code != 99) return 1;
  if (invokeMaker(makePrivTag) != 49) return 2;
  return 0;
}

export function test_i64_inc_and_compound_assign(): i32 {
  let v: i64 = 10i64;
  v++;
  if (v != 11i64) return 1;
  v--;
  if (v != 10i64) return 2;
  let m = 3;
  m *= 4;
  m |= 1;
  if (m != 13) return 3;
  return 0;
}

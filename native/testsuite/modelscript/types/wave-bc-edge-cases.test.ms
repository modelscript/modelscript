// SPDX-License-Identifier: AGPL-3.0-or-later
// Regression coverage for Waves B & C hardening:
// 1. 2D inline arrays (`i32[4][4]`, `i32[3][5]`) layout, reads, and writes
// 2. Diverging `never` ternary in statement and expression positions + returning `never` ident
// 3. `@repr(packed)` odd-offset `i64`/`i32`/`u16` initialization, reads, and writes
// 4. Unit expressions `d * 0` / `0 * d` preserved across `passes/opt.ms`
// 5. Valid in-bounds refinement compound assignments (`+=`, `++`, `-=`)
import { panic } from "@modelscript/std/core/panic";

struct Mat4 {
  m: i32[4][4];
}

struct Mat3x5 {
  a: i32[3][5];
}

static_assert(sizeof(Mat4) == 64);
static_assert(alignof(Mat4) == 4);
static_assert(sizeof(Mat3x5) == 60);
static_assert(alignof(Mat3x5) == 4);

@repr(packed)
struct PackedOdd {
  tag: u8;
  wide: i64;
  mid: i32;
  tail: u16;
}

static_assert(sizeof(PackedOdd) == 15);
static_assert(alignof(PackedOdd) == 1);
static_assert(offsetof(PackedOdd, tag) == 0);
static_assert(offsetof(PackedOdd, wide) == 1);
static_assert(offsetof(PackedOdd, mid) == 9);
static_assert(offsetof(PackedOdd, tail) == 13);

type Percent = i32 where self >= 0 && self <= 100;

function die(): never {
  panic("boom");
}

function divergeStmt(cond: bool): never {
  die() if cond else die();
}

function divergeExpr(cond: bool): i32 {
  let v: i32 = die() if cond else die();
  return v;
}

function forwardNever(x: never): never {
  return x;
}

function guardNeverStmt(ok: bool): i32 {
  if (ok) return 7;
  divergeStmt(ok);
}

function guardNeverExpr(ok: bool): i32 {
  if (ok) return 11;
  return divergeExpr(ok);
}

function guardForwardNever(ok: bool): i32 {
  if (ok) return 13;
  forwardNever(die());
}

export function test_2d_inline_arrays(): i32 {
  let mat = Mat4 {};
  mat.m[0][0] = 1;
  mat.m[2][3] = 42;
  mat.m[3][1] = 99;
  if (mat.m[0][0] != 1) return 1;
  if (mat.m[2][3] != 42) return 2;
  if (mat.m[3][1] != 99) return 3;
  if (mat.m[1][2] != 0) return 4;
  if (mat.m[2][2] != 0) return 5;

  // `i32[3][5]` is `(i32[3])[5]`: 5 elements, each an inline `i32[3]` row.
  let m35 = Mat3x5 {};
  for (let r = 0; r < 5; r += 1) {
    for (let c = 0; c < 3; c += 1) {
      m35.a[r][c] = r * 10 + c;
    }
  }
  if (m35.a[0][2] != 2) return 6;
  if (m35.a[3][1] != 31) return 7;
  if (m35.a[4][2] != 42) return 8;
  return 0;
}

export function test_diverging_ternary_and_never_return(): i32 {
  if (guardNeverStmt(true) != 7) return 1;
  if (guardNeverExpr(true) != 11) return 2;
  if (guardForwardNever(true) != 13) return 3;
  return 0;
}

export function test_packed_odd_offset_read_write(): i32 {
  let p = PackedOdd {
    tag: 7 as u8,
    wide: (1234567890123 as i64),
    mid: -42,
    tail: 500 as u16,
  };
  if (p.tag != (7 as u8)) return 1;
  if (p.wide != (1234567890123 as i64)) return 2;
  if (p.mid != -42) return 3;
  if (p.tail != (500 as u16)) return 4;

  p.wide = (9876543210123 as i64);
  p.mid = 1337;
  p.mid += 3;
  p.tail = 1024 as u16;
  if (p.tag != (7 as u8)) return 5;
  if (p.wide != (9876543210123 as i64)) return 6;
  if (p.mid != 1340) return 7;
  if (p.tail != (1024 as u16)) return 8;
  return 0;
}

export function test_unit_mul_zero_and_refinement_ok(): i32 {
  let d = 10.0 m;
  let z1: f64<m> = d * 0;
  let z2: f64<m> = 0 * d;
  if (z1 != 0.0 m || z2 != 0.0 m) return 1;

  let dTyped: f64<m> = 12.5 m;
  let z3: f64<m> = dTyped * 0;
  let z4: f64<m> = 0 * dTyped;
  if (z3 != 0.0 m || z4 != 0.0 m) return 2;

  let p: Percent = 40;
  p += 30;
  p++;
  p -= 11;
  if (p != 60) return 3;
  return 0;
}

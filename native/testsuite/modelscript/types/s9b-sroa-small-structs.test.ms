// SPDX-License-Identifier: AGPL-3.0-or-later
// Track S9B tests: SROA for small (1-2 scalar field) value-struct locals,
// soundness fallbacks for escaping/address-taken/reassigned value structs,
// and exact string-literal deduplication.

struct Point {
  x: f64;
  y: f64;
}

struct Pair {
  a: i32;
  b: i32;
}

struct WrapI32 {
  v: i32;
}

struct WrapU32 {
  v: u32;
}

struct WrapBool {
  v: bool;
}

struct WrapI64 {
  v: i64;
}

struct WrapF32 {
  v: f32;
}

struct MixedI64Bool {
  flag: bool;
  count: i64;
}

struct MixedU32F32 {
  u: u32;
  f: f32;
}

struct DefaultPair {
  a: i32;
  b: i32;
}

@no_inline
function consumePair(p: Pair): i32 {
  return p.a * 10 + p.b;
}

@no_inline
function makePoint(x: f64, y: f64): Point {
  return Point { x: x, y: y };
}

@no_inline
function mutateViaPtr(p: Pair*): void {
  p.a = p.a + 100;
  p.b = p.b + 200;
}

@no_inline
function mutateI32Ptr(vp: i32*): void {
  unsafe {
    *vp = *vp + 50;
  }
}

@no_inline
function sroaPointKernel(n: i32): f64 {
  let p = Point { x: 1.5, y: 2.5 };
  let i = 0;
  while (i < n) {
    p.x += 0.5;
    p.y -= 0.25;
    i += 1;
  }
  return p.x * 2.0 + p.y * 4.0;
}

@no_inline
function sroaPairKernel(n: i32): i32 {
  let p = Pair { a: 3, b: 7 };
  let i = 0;
  while (i < n) {
    let nextA = p.b;
    p.b = p.a + p.b;
    p.a = nextA;
    i += 1;
  }
  p.a += 10;
  p.b -= 5;
  return p.a * 100 + p.b;
}

@no_inline
function sroaForInitKernel(n: i32): i32 {
  let acc = 0;
  for (let p = Pair { a: 0, b: 1 }; p.a < n; p.a += 1) {
    acc += p.a * p.b;
    p.b += 2;
  }
  return acc;
}

@no_inline
function sroaSingleFieldScalars(): i32 {
  let wi = WrapI32 { v: 11 };
  let wu = WrapU32 { v: 22 as u32 };
  let wb = WrapBool { v: false };
  let w64 = WrapI64 { v: 10000000000 };
  let wf = WrapF32 { v: 1.5 as f32 };

  wi.v += 4;
  if (wi.v != 15) return 1;
  wu.v += 8 as u32;
  if (wu.v != (30 as u32)) return 2;
  wb.v = true;
  if (!wb.v) return 3;
  w64.v += 5000000000;
  if (w64.v != 15000000000) return 4;
  wf.v += 2.5 as f32;
  if ((wf.v as i32) != 4) return 5;
  return 0;
}

export function test_sroa_point_and_pair(): i32 {
  // n = 4: x = 1.5 + 2.0 = 3.5, y = 2.5 - 1.0 = 1.5 -> 7.0 + 6.0 = 13.0
  let pf = sroaPointKernel(4);
  if (pf != 13.0) return 1;

  // fib-like from (3, 7):
  // i=0: (7, 10)
  // i=1: (10, 17)
  // i=2: (17, 27)
  // i=3: (27, 44)
  // +10, -5 => (37, 39) => 3739
  if (sroaPairKernel(4) != 3739) return 2;

  // a=0,b=1 -> acc+=0, b=3
  // a=1,b=3 -> acc+=3, b=5
  // a=2,b=5 -> acc+=10, b=7
  // a=3,b=7 -> acc+=21, b=9
  // total = 34
  if (sroaForInitKernel(4) != 34) return 3;
  return 0;
}

export function test_sroa_single_and_mixed_scalars(): i32 {
  let rc = sroaSingleFieldScalars();
  if (rc != 0) return rc;

  let m = MixedI64Bool { flag: false, count: 40 };
  if (m.flag) return 10;
  m.count += 2;
  m.flag = m.count == 42;
  if (!m.flag || m.count != 42) return 11;

  let uf = MixedU32F32 { u: 7 as u32, f: 3.25 as f32 };
  uf.u -= 2 as u32;
  uf.f -= 0.25 as f32;
  if (uf.u != (5 as u32) || uf.f != (3.0 as f32)) return 12;

  // Omitted field must zero-initialize to 0.
  let d = DefaultPair { a: 77 };
  if (d.a != 77 || d.b != 0) return 13;

  // Loop re-initialization must overwrite both fields every iteration.
  let total = 0;
  let k = 0;
  while (k < 4) {
    let tmp = Pair { a: k + 1 };
    total += tmp.a * 10 + tmp.b;
    tmp.b = 999;
    k += 1;
  }
  if (total != 100) return 14;
  return 0;
}

export function test_sroa_escape_fallbacks(): i32 {
  // 1. Passed to a function
  let p1 = Pair { a: 4, b: 2 };
  if (consumePair(p1) != 42) return 1;

  // 2. Returned from a function
  let pt = makePoint(3.0, 4.0);
  if (pt.x * pt.x + pt.y * pt.y != 25.0) return 2;

  // 3. Copied to another struct local
  let src = Pair { a: 5, b: 6 };
  let copy = src;
  copy.a = 99;
  if (src.a != 5 || src.b != 6 || copy.a != 99 || copy.b != 6) return 3;

  // 4. Address-taken (pointer cast escape and individual field `&fp.a`)
  let ap = Pair { a: 1, b: 2 };
  unsafe {
    mutateViaPtr(ap as usize as Pair*);
  }
  if (ap.a != 101 || ap.b != 202) return 4;

  let fp = Pair { a: 7, b: 8 };
  mutateI32Ptr(&fp.a);
  if (fp.a != 57 || fp.b != 8) return 5;

  // 5. Reassigned wholesale
  let rp = Pair { a: 1, b: 2 };
  rp = Pair { a: 8, b: 9 };
  if (rp.a != 8 || rp.b != 9) return 6;

  return 0;
}

export function test_sroa_nested_record_lit_and_string_dedup(): i32 {
  let inner = Pair { a: 12, b: 30 };
  let outer = Pair { a: inner.a + inner.b, b: inner.a - 7 };
  if (outer.a != 42 || outer.b != 5) return 1;

  // Identical literals should share the exact same bytes (and address after dedup).
  let s1 = "s9b_dedup_token";
  let s2 = "s9b_dedup_token";
  let s3 = "s9b_dedup_token";
  if ((s1 as usize) != (s2 as usize)) return 2;
  if ((s2 as usize) != (s3 as usize)) return 3;

  // Empty literals dedup safely.
  let e1 = "";
  let e2 = "";
  if ((e1 as usize) != (e2 as usize)) return 4;
  unsafe {
    if ((e1 as u8*)[0] != 0) return 5;
  }

  // Prefix / embedded NUL literals must NOT merge!
  let pShort = "abc";
  let pNull = "abc\0def";
  if ((pShort as usize) == (pNull as usize)) return 6;
  unsafe {
    if ((pNull as u8*)[0] != 'a' || (pNull as u8*)[3] != 0 || (pNull as u8*)[4] != 'd') return 7;
  }
  return 0;
}

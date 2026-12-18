// SPDX-License-Identifier: AGPL-3.0-or-later
// Track S8A: Verifies compact `max(sizes)` payload layout for tagged `enum`s and `A | B` unions,
// including `sizeof` reduction, nested value structs, cloning, equality, `switch`, `is`, and `as?`.
import { arenaInit } from "@modelscript/std/mem/arena";

struct Big24 {
  a: i64;
  b: i64;
  c: i64;
}

struct Big24A {
  x: i64;
  y: i64;
  z: i64;
}

struct Big24B {
  p: i64;
  q: i64;
  r: i64;
}

enum E64 {
  A(i64),
  B(i64),
  C(i64),
}

enum E32 {
  X(i32),
  Y(f32),
  Z(bool),
}

enum EMix {
  Pair(a: i32, b: i32),
  Wide(w: i64),
  Tiny(t: i8),
}

enum EBig {
  One(Big24),
  Two(Big24),
  Small(i32),
}

enum OuterEnum {
  Left(E64),
  Right(E64),
}

function widenU2ToU3(u: i32 | f32): i32 | f32 | bool {
  return u;
}

function readU3(u: i32 | f32 | bool): i32 {
  if (u is i32) return u;
  if (u is f32) return u as i32;
  if (u is bool) return 1 if u else 0;
  return -1;
}

function evalE64(e: E64): i64 {
  switch (e) {
    E64.A(v) => { return v + 1i64; }
    E64.B(v) => { return v + 2i64; }
    E64.C(v) => { return v + 3i64; }
  }
  return -1i64;
}

export function test_compact_enum_sizes_and_payloads(): i32 {
  arenaInit(4);

  // Sequential sizes would have been: E64=32, E32=16, EMix=24, EBig=64, OuterEnum=72.
  if (sizeof(E64) != 16) return 1;
  if (sizeof(E32) != 8) return 2;
  if (sizeof(EMix) != 16) return 3;
  if (sizeof(EBig) != 32) return 4;
  if (sizeof(OuterEnum) != 24) return 5;

  let a = E64.A(1000000000000i64);
  let b = E64.B(2000000000000i64);
  let c = E64.C(3000000000000i64);
  if (evalE64(a) != 1000000000001i64) return 10;
  if (evalE64(b) != 2000000000002i64) return 11;
  if (evalE64(c) != 3000000000003i64) return 12;

  // Value-struct copy independence and tag-aware equality.
  let a2 = a;
  if (a != a2) return 13;
  if (a == b) return 14;

  // Multi-field variant overlapping i64 and i8 variants.
  let m1 = EMix.Pair(11, 22);
  let m2 = EMix.Wide(0x123456789ABCi64);
  let m3 = EMix.Tiny(7 as i8);
  switch (m1) {
    EMix.Pair(p, q) => { if (p != 11 || q != 22) return 15; }
    _ => { return 16; }
  }
  switch (m2) {
    EMix.Wide(w) => { if (w != 0x123456789ABCi64) return 17; }
    _ => { return 18; }
  }
  switch (m3) {
    EMix.Tiny(t) => { if (t != (7 as i8)) return 19; }
    _ => { return 20; }
  }
  if (m3 != EMix.Tiny(7 as i8)) return 21;
  if (m3 == EMix.Tiny(8 as i8)) return 22;

  // Large nested value-struct variant cloning and equality.
  let big = EBig.One(Big24 { a: 10i64, b: 20i64, c: 30i64 });
  let bigCopy = big;
  if (big != bigCopy) return 23;
  switch (bigCopy) {
    EBig.One(v) => {
      if (v.a != 10i64 || v.b != 20i64 || v.c != 30i64) return 24;
    }
    _ => { return 25; }
  }

  // Nested compact enum inside compact enum.
  let oe = OuterEnum.Right(E64.C(99i64));
  let oeCopy = oe;
  if (oe != oeCopy) return 26;
  switch (oeCopy) {
    OuterEnum.Right(inner) => { if (evalE64(inner) != 102i64) return 27; }
    _ => { return 28; }
  }

  return 0;
}

export function test_compact_union_sizes_and_ops(): i32 {
  arenaInit(4);

  // Sequential sizes would have been:
  //   (i32 | f32 | bool) = 16 -> compact 8
  //   (i32 | i64 | f64)  = 24 -> compact 16
  //   (Big24A | Big24B | i32) = 56 -> compact 32
  let szU3: i32 | f32 | bool = 0;
  let szW: i32 | i64 | f64 = 0i64;
  let szBigU: Big24A | Big24B | i32 = 0;
  if (sizeof(szU3) != 8) return 1;
  if (sizeof(szW) != 16) return 2;
  if (sizeof(szBigU) != 32) return 3;

  let u2: i32 | f32 = 42;
  let u3 = widenU2ToU3(u2);
  if (readU3(u3) != 42) return 10;

  let uf: i32 | f32 | bool = 3.5 as f32;
  if (readU3(uf) != 3) return 11;

  let ub: i32 | f32 | bool = true;
  if (readU3(ub) != 1) return 12;

  let ub2 = ub;
  if (ub != ub2) return 13;
  if (ub == u3) return 14;

  let w: i32 | i64 | f64 = 0x112233445566i64;
  if (w is i64) {
    if (w != 0x112233445566i64) return 15;
  } else {
    return 16;
  }

  let bigU: Big24A | Big24B | i32 = Big24B { p: 1i64, q: 2i64, r: 3i64 };
  let bigU2 = bigU;
  if (bigU != bigU2) return 17;
  if (bigU2 is Big24B) {
    if (bigU2.p != 1i64 || bigU2.q != 2i64 || bigU2.r != 3i64) return 18;
  } else {
    return 19;
  }

  let asI32 = u3 as? i32;
  if (asI32 == null || asI32 != 42) return 20;
  let asF32 = u3 as? f32;
  if (asF32 != null) return 21;

  return 0;
}

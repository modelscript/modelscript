// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc, arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";
import { cStringLength } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import { Mat4, NdView2 } from "@modelscript/std/math";

struct Pair {
  a: i32;
  b: i32;
}

@effects(no_alloc)
function svLiteral(cstr: u8*): String {
  return String { data: cstr, len: cStringLength(cstr as usize) as isize };
}

@effects(no_alloc)
function sv(cstr: u8*): String {
  return String.fromCString(cstr as usize);
}

@effects(no_alloc)
function maybeStringView(flag: bool, ptr: u8*): String? {
  if (!flag) return null;
  let s = svLiteral(ptr);
  return s;
}

@effects(no_alloc)
function maybeStringViewTernary(flag: bool, a: u8*, b: u8*): String? {
  let sa = svLiteral(a);
  let sb: String? = svLiteral(b) if flag else null;
  return sb if flag else sa;
}

@effects(no_alloc)
function maybePair(flag: bool, a: i32, b: i32): Pair? {
  if (!flag) return null;
  return Pair { a: a, b: b };
}

@effects(no_alloc)
function maybePairLvalue(flag: bool, p: Pair): Pair? {
  if (!flag) return null;
  return p;
}

@effects(no_alloc)
function maybePairForward(flag: bool, a: i32, b: i32): Pair? {
  let p = maybePair(flag, a, b);
  return p;
}

@effects(no_alloc)
function maybeMat4Inverse(m: Mat4): Mat4? {
  return m.inverse();
}

@effects(no_alloc)
function maybeNdView2(data: f64*, rows: isize, cols: isize, ok: bool): NdView2<f64>? {
  if (!ok) return null;
  return NdView2<f64>.fromRowMajor(data, rows, cols);
}

@effects(no_alloc)
function callStringViewOnce(i: i32): i32 {
  let s = maybeStringView((i & 1) == 0, "hello" as u8*);
  let _clobber = svLiteral("zzzzz" as u8*);
  if ((i & 1) == 0) {
    if (s == null) return 1;
    unsafe {
      if (s.data[0] != 104u8) return 2;
    }
    if (!s.equals(svLiteral("hello" as u8*))) return 3;
  } else {
    if (s != null) return 4;
  }
  let t = maybeStringViewTernary((i & 1) == 0, "alpha" as u8*, "bravo" as u8*);
  let _clobber2 = svLiteral("yyyyy" as u8*);
  if (t == null) return 5;
  if ((i & 1) == 0) {
    if (!t.equals(svLiteral("bravo" as u8*))) return 6;
  } else {
    if (!t.equals(svLiteral("alpha" as u8*))) return 7;
  }
  return 0;
}

@effects(no_alloc)
function callPairOnce(i: i32): i32 {
  let b0 = arenaAllocatedBytes();
  let p = maybePair((i & 1) == 0, i, i + 10);
  let _c = maybePair(true, -99, -88);
  if (arenaAllocatedBytes() != b0) return 21;
  if ((i & 1) == 0) {
    if (p == null || p.a != i || p.b != i + 10) return 1;
  } else {
    if (p != null) return 2;
  }
  let lv = maybePairLvalue((i & 1) == 1, Pair { a: i + 1, b: i + 2 });
  let _c2 = Pair { a: 777, b: 888 };
  if (arenaAllocatedBytes() != b0) return 22;
  if ((i & 1) == 1) {
    if (lv == null || lv.a != i + 1 || lv.b != i + 2) return 3;
  } else {
    if (lv != null) return 4;
  }
  let fw = maybePairForward((i & 1) == 0, i + 3, i + 4);
  if (arenaAllocatedBytes() != b0) return 23;
  if ((i & 1) == 0) {
    if (fw == null || fw.a != i + 3 || fw.b != i + 4) return 5;
  } else {
    if (fw != null) return 6;
  }
  return 0;
}

@effects(no_alloc)
function callMat4Once(i: i32, good: Mat4, singular: Mat4): i32 {
  if ((i & 1) == 0) {
    let inv = maybeMat4Inverse(good);
    if (inv == null) return 1;
    let d00 = inv.get(0, 0);
    let d11 = inv.get(1, 1);
    if (d00 < 0.49 || d00 > 0.51) return 2;
    if (d11 < 0.24 || d11 > 0.26) return 3;
  } else {
    let invNull = maybeMat4Inverse(singular);
    if (invNull != null) return 4;
  }
  return 0;
}

@effects(no_alloc)
function callStringViewCtorOnce(i: i32): i32 {
  let b0 = arenaAllocatedBytes();
  let s1 = String.fromCString("hello" as usize);
  let s2 = String.fromBytes("world" as u8*, 5);
  if (arenaAllocatedBytes() != b0) return 11;
  unsafe {
    if (s1.len != 5 || s1.data[0] != 104u8) return 1;
    if (s2.len != 5 || s2.data[0] != 119u8) return 2;
  }
  if ((i & 1) == 0) {
    if (!s1.equals(String.fromBytes("hello" as u8*, 5))) return 3;
  } else {
    if (!s2.equals(String.fromCString("world" as usize))) return 4;
  }
  if (arenaAllocatedBytes() != b0) return 12;
  return 0;
}

@effects(no_alloc)
function callNdViewOnce(i: i32, buf: f64*): i32 {
  let v = maybeNdView2(buf, 2, 2, (i & 1) == 0);
  if ((i & 1) == 0) {
    if (v == null) return 1;
    if (v.get(0, 1) != 2.0 || v.get(1, 0) != 3.0) return 2;
  } else {
    if (v != null) return 3;
  }
  return 0;
}

export function test_opt_value_struct_no_alloc(): i32 {
  arenaInit(4);

  unsafe {
    let buf = alloc(4 * 8) as f64*;
    buf[0] = 1.0;
    buf[1] = 2.0;
    buf[2] = 3.0;
    buf[3] = 4.0;

    let good = Mat4.identity();
    good.set(0, 0, 2.0);
    good.set(1, 1, 4.0);
    let singular = Mat4.zero();

    // Warmup / aliasing check with two live String? values across clobbering calls.
    let s1 = maybeStringView(true, "delta" as u8*);
    if (s1 == null) return 10;
    let _z1 = sv("zzzzz" as u8*);
    if (s1.data[0] != 100u8 || !s1.equals(sv("delta" as u8*))) return 11;
    let s2 = maybeStringView(true, "alpha" as u8*);
    if (s2 == null) return 12;
    let _z2 = sv("zzzzz" as u8*);
    if (s2.data[0] != 97u8 || !s2.equals(sv("alpha" as u8*))) return 13;
    if (s1.data[0] != 100u8 || !s1.equals(sv("delta" as u8*))) return 14;

    // Null + non-null alias check for Pair?.
    let p1 = maybePair(true, 11, 22);
    let p2 = maybePair(true, 33, 44);
    if (p1 == null || p2 == null) return 15;
    if (p1.a != 11 || p1.b != 22 || p2.a != 33 || p2.b != 44) return 16;

    // Strictly zero arena allocations across 200 calls per type.
    let before = arenaAllocatedBytes();
    for (let i = 0; i < 200; i += 1) {
      let rc1 = callStringViewOnce(i);
      if (rc1 != 0) return 100 + rc1;
      if (arenaAllocatedBytes() != before) return 501;
      let rc2 = callPairOnce(i);
      if (rc2 != 0) return 200 + rc2;
      if (arenaAllocatedBytes() != before) return 502;
      let rc3 = callMat4Once(i, good, singular);
      if (rc3 != 0) return 300 + rc3;
      if (arenaAllocatedBytes() != before) return 503;
      let rc4 = callNdViewOnce(i, buf);
      if (rc4 != 0) return 400 + rc4;
      if (arenaAllocatedBytes() != before) return 504;
      let rc5 = callStringViewCtorOnce(i);
      if (rc5 != 0) return 600 + rc5;
      if (arenaAllocatedBytes() != before) return 505;
    }
    let after = arenaAllocatedBytes();
    if (after != before) return 500;

    return 0;
  }
}
